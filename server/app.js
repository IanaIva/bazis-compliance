import express from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { cfg, ROOT } from './config.js';
import { q, kv } from './db.js';
import { INDUSTRIES, FLAGS, industryByOkved, byCode, CATALOG, derive } from './catalog.js';
import { dashboard, getCompany, companyReqs, setStep, ntfSettings, NTF_DEFAULT } from './service.js';
import { ask } from './rag.js';
import { search, chunkById, sourceChunks, lawRefs, invalidate, stats } from './search.js';
import { model, train } from './classifier.js';
import { ingestFile } from './ingest.js';
import { runMonitor } from './monitor.js';
import { warmup } from './embed.js';
import * as giga from './gigachat.js';
import * as jev from './jev.js';
import { dropDocIndex } from './vecstore.js';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: '200kb' }));
app.use((req, res, next) => { res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin' }); next(); });

// ---------- вспомогательное ----------
const H = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const fail = (status, message) => Object.assign(new Error(message), { status });
const hashPass = (pw, salt = crypto.randomBytes(16).toString('hex')) => `${salt}:${crypto.scryptSync(pw, salt, 64).toString('hex')}`;
const checkPass = (pw, stored) => { const [salt, h] = stored.split(':'); const a = Buffer.from(h, 'hex'), b = crypto.scryptSync(pw, salt, 64); return a.length === b.length && crypto.timingSafeEqual(a, b); };
const cookies = req => Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=').map(decodeURIComponent)).filter(c => c[0]));
function startSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  q.run(`INSERT INTO sessions (token, user_id, expires) VALUES (?, ?, datetime('now', '+30 days'))`, token, userId);
  res.cookie('bz_sid', token, { httpOnly: true, sameSite: 'lax', maxAge: 30 * 864e5, secure: cfg.publicUrl.startsWith('https') });
}
function currentUser(req) {
  const t = cookies(req).bz_sid; if (!t) return null;
  return q.get(`SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.expires > datetime('now')`, t) || null;
}
const auth = (req, res, next) => { req.user = currentUser(req); if (!req.user) return next(fail(401, 'Требуется вход')); next(); };
const withCompany = (req, res, next) => { req.company = getCompany(req.user.id); if (!req.company) return next(fail(409, 'Сначала заполните профиль компании')); next(); };
const admin = (req, res, next) => req.user.role === 'admin' ? next() : next(fail(403, 'Только для администратора'));
const hits = new Map();
const limit = (name, max, perMs) => (req, res, next) => {
  const k = name + ':' + (req.user?.id || req.ip), now = Date.now(), arr = (hits.get(k) || []).filter(t => now - t < perMs);
  if (arr.length >= max) return next(fail(429, 'Слишком много запросов, попробуйте чуть позже')); arr.push(now); hits.set(k, arr); next();
};

// ---------- учётные записи ----------
app.post('/api/auth/register', limit('reg', 10, 3600e3), H((req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase(), password = String(req.body.password || ''), name = String(req.body.name || '').trim().slice(0, 80);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw fail(400, 'Укажите корректный e-mail');
  if (password.length < 8) throw fail(400, 'Пароль — не короче 8 символов');
  if (q.get('SELECT 1 FROM users WHERE email = ?', email)) throw fail(409, 'Такой e-mail уже зарегистрирован — войдите');
  const first = !q.get('SELECT 1 FROM users LIMIT 1'), role = first || email === cfg.adminEmail ? 'admin' : 'user';
  const id = q.run('INSERT INTO users (email, pass, name, role) VALUES (?,?,?,?)', email, hashPass(password), name, role).lastInsertRowid;
  startSession(res, id); res.json({ ok: true, role });
}));
app.post('/api/auth/login', limit('login', 12, 600e3), H((req, res) => {
  const u = q.get('SELECT * FROM users WHERE email = ?', String(req.body.email || '').trim().toLowerCase());
  if (!u || !checkPass(String(req.body.password || ''), u.pass)) throw fail(401, 'Неверный e-mail или пароль');
  startSession(res, u.id); res.json({ ok: true, hasCompany: !!getCompany(u.id) });
}));
app.post('/api/auth/logout', (req, res) => { const t = cookies(req).bz_sid; if (t) q.run('DELETE FROM sessions WHERE token = ?', t); res.clearCookie('bz_sid'); res.json({ ok: true }); });

// ---------- профиль компании ----------
app.get('/api/meta', (req, res) => res.json({ industries: INDUSTRIES.map(({ id, name, hint }) => ({ id, name, hint })), flags: FLAGS, dadata: !!cfg.dadataToken }));
app.get('/api/okved/:code', (req, res) => res.json({ industry: industryByOkved(req.params.code) }));
app.get('/api/inn/:inn', auth, limit('inn', 20, 3600e3), H(async (req, res) => {
  if (!cfg.dadataToken) throw fail(501, 'Автозаполнение по ИНН не подключено (нужен DADATA_TOKEN)');
  const r = await fetch('https://suggestions.dadata.ru/suggestions/api/4_1/rs/findById/party', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Token ' + cfg.dadataToken }, body: JSON.stringify({ query: String(req.params.inn).replace(/\D/g, '') }), signal: AbortSignal.timeout(10000) });
  const s = (await r.json()).suggestions?.[0]; if (!s) throw fail(404, 'Организация с таким ИНН не найдена');
  res.json({ name: s.value, inn: s.data.inn, okved: s.data.okved || '', industry: industryByOkved(s.data.okved || ''), address: s.data.address?.value || '', employees: s.data.employee_count ?? null });
}));
app.get('/api/company', auth, (req, res) => { const c = getCompany(req.user.id); res.json(c ? { ...c, flags: JSON.parse(c.flags) } : null); });
app.put('/api/company', auth, H((req, res) => {
  const b = req.body || {}, name = String(b.name || '').trim().slice(0, 120), inn = String(b.inn || '').replace(/\D/g, ''), okved = String(b.okved || '').trim().slice(0, 12);
  if (!name) throw fail(400, 'Укажите название компании');
  if (inn && ![10, 12].includes(inn.length)) throw fail(400, 'ИНН — 10 или 12 цифр');
  if (okved && !/^\d{2}(\.\d{1,2}){0,2}$/.test(okved)) throw fail(400, 'ОКВЭД — в формате 56.10');
  const industry = INDUSTRIES.some(i => i.id === b.industry) ? b.industry : industryByOkved(okved);
  if (!industry) throw fail(400, 'Выберите вид деятельности');
  const premises = ['rent', 'own', 'none'].includes(b.premises) ? b.premises : 'rent';
  const employees = Math.max(0, Math.min(100000, Math.round(+b.employees || 0))), area = premises === 'none' ? 0 : Math.max(0, Math.min(1e6, Math.round(+b.area || 0)));
  const flags = {}; for (const f of FLAGS) flags[f.id] = !!b.flags?.[f.id];
  const role = String(b.role || 'Владелец').slice(0, 40);
  q.run(`INSERT INTO companies (user_id, name, inn, okved, industry, role, employees, area, premises, flags) VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET name=excluded.name, inn=excluded.inn, okved=excluded.okved, industry=excluded.industry, role=excluded.role, employees=excluded.employees, area=excluded.area, premises=excluded.premises, flags=excluded.flags, updated_at=datetime('now')`,
    req.user.id, name, inn, okved, industry, role, employees, area, premises, JSON.stringify(flags));
  const c = getCompany(req.user.id), { on } = companyReqs(c);
  jev.ensureScores(c);
  res.json({ ok: true, applicable: on.length });
}));

// ---------- рабочий стол ----------
app.get('/api/bootstrap', auth, withCompany, (req, res) => res.json(dashboard(req.user, req.company)));
app.post('/api/requirements/:code/steps', auth, withCompany, H((req, res) => res.json({ done: setStep(req.company, req.params.code, +req.body.j, !!req.body.v) })));
app.get('/api/requirements/:code/source', auth, withCompany, H((req, res) => {
  const r = byCode.get(req.params.code); if (!r?.doc) return res.json({ chunks: [] });
  res.json({ chunks: sourceChunks(r.doc, lawRefs(r.law), model()?.embByCode.get(r.code)) });
}));
app.post('/api/ask', auth, withCompany, limit('ask', 30, 600e3), H(async (req, res) => {
  const question = String(req.body.q || '').trim().slice(0, 500); if (question.length < 3) throw fail(400, 'Задайте вопрос');
  const { on, profile } = companyReqs(req.company), r = await ask(req.company, profile, on, question);
  q.run('INSERT INTO chats (company_id, question, answer, citations, mode, ms) VALUES (?,?,?,?,?,?)', req.company.id, question, r.answer, JSON.stringify(r.citations.map(c => ({ id: c.id, label: c.label }))), r.mode, r.ms);
  res.json(r);
}));
app.get('/api/search', auth, limit('search', 60, 600e3), H(async (req, res) => {
  const hitsList = await search(String(req.query.q || '').slice(0, 300), { k: 10 });
  res.json(hitsList.map(h => ({ id: h.id, doc: h.doc.short, ref: h.ref, heading: h.heading, text: h.text, url: h.doc.source_url })));
}));
app.get('/api/chunk/:id', auth, (req, res, next) => { const c = chunkById(+req.params.id); c ? res.json(c) : next(fail(404, 'Фрагмент не найден')); });

// ---------- уведомления и заявки ----------
app.put('/api/notifications/settings', auth, withCompany, H((req, res) => {
  const b = req.body || {}, s = { on: !!b.on, kinds: {}, ch: {}, email: String(b.email || '').trim().slice(0, 120), freq: b.freq === 'week' ? 'week' : 'now' };
  for (const k of Object.keys(NTF_DEFAULT.kinds)) s.kinds[k] = !!b.kinds?.[k];
  for (const k of Object.keys(NTF_DEFAULT.ch)) s.ch[k] = !!b.ch?.[k];
  if (s.ch.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.email)) throw fail(400, 'Укажите e-mail для уведомлений');
  q.run('INSERT INTO notif_settings (company_id, json) VALUES (?, ?) ON CONFLICT(company_id) DO UPDATE SET json = excluded.json', req.company.id, JSON.stringify(s));
  res.json({ ntf: ntfSettings(req.company.id, req.user.email), smtp: !!cfg.smtp });
}));
app.post('/api/notifications/read', auth, withCompany, (req, res) => { q.run(`UPDATE notifications SET read_at = datetime('now') WHERE company_id = ? AND read_at IS NULL`, req.company.id); res.json({ ok: true }); });
app.post('/api/bank/apply', auth, withCompany, H((req, res) => {
  const { on } = companyReqs(req.company), codes = new Set((req.body.codes || []).map(String));
  const items = on.filter(r => codes.has(r.code) && r.cost > 0 && !r.done.every(Boolean)).map(r => ({ code: r.code, s: r.s, cost: r.cost }));
  if (!items.length) throw fail(400, 'Выберите хотя бы одно требование с затратами');
  const total = items.reduce((a, i) => a + i.cost, 0), number = 'BZ-' + String(Date.now()).slice(-6);
  q.run('INSERT INTO bank_apps (company_id, number, items, total, product, insurance) VALUES (?,?,?,?,?,?)', req.company.id, number, JSON.stringify(items), total, req.body.product === 'loan' ? 'loan' : 'card', req.body.insurance ? 1 : 0);
  res.json({ number, total });
}));

// ---------- администрирование ----------
// согласие Jev с экспертными правилами по всем компаниям: доля пар «компания × требование», где оценка Jev (порог 0.5) совпала с правилом
function jevAgreement() {
  let n = 0, same = 0, fp = 0, fn = 0;
  for (const c of q.all('SELECT * FROM companies')) { const js = jev.scoresFor(c); if (!js) continue; const p = derive(c);
    for (const r of CATALOG) { const v = js.get(r.code); if (typeof v !== 'number') continue; const rule = !!r.rule(p), yes = v >= .5; n++; if (rule === yes) same++; else if (yes) fp++; else fn++; } }
  return n ? { pairs: n, agree: same / n, jevOnly: fp, ruleOnly: fn } : null;
}
const upload = multer({ dest: cfg.uploadDir, limits: { fileSize: 40 * 1024 * 1024 } });
const jobs = { monitor: null, train: null };
app.get('/api/admin/status', auth, admin, H(async (req, res) => res.json({
  docs: q.all('SELECT id, code, short, title, authority, origin, chunk_count, edition_note, valid_until, source_url, fetched_at, checked_at FROM documents ORDER BY origin DESC, short'),
  stats: stats(), model: model()?.info || null, gigachat: await giga.ping(), smtp: !!cfg.smtp, jev: { ...(await jev.ping()), usage: jev.usage, agreement: jevAgreement() },
  monitor: { lastRun: kv.get('monitor.lastRun'), last: kv.get('monitor.lastResult'), running: jobs.monitor === 'running', intervalHours: cfg.monitorHours },
  training: jobs.train, users: q.get('SELECT count(*) n FROM users').n, companies: q.get('SELECT count(*) n FROM companies').n,
  chats: q.all('SELECT question, mode, ms, created_at FROM chats ORDER BY id DESC LIMIT 10'),
  changes: q.all('SELECT d.short, c.detected_at, c.added, c.removed, c.refs FROM doc_changes c JOIN documents d ON d.id = c.doc_id ORDER BY c.id DESC LIMIT 10'),
})));
app.post('/api/admin/upload', auth, admin, upload.single('file'), H(async (req, res) => {
  if (!req.file) throw fail(400, 'Файл не получен');
  const name = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
  try { const r = await ingestFile(req.file.path, { name, title: String(req.body.title || '').trim() || undefined }); invalidate(); res.json({ ok: true, chunks: r.chunks, changed: r.changed, name }); }
  finally { fs.rm(req.file.path, () => {}); }
}));
app.delete('/api/admin/docs/:id', auth, admin, (req, res, next) => {
  const d = q.get('SELECT origin FROM documents WHERE id = ?', +req.params.id); if (!d) return next(fail(404, 'Документ не найден'));
  if (d.origin !== 'upload') return next(fail(400, 'Удалять можно только загруженные вами документы'));
  dropDocIndex(+req.params.id); q.run('DELETE FROM documents WHERE id = ?', +req.params.id); invalidate(); res.json({ ok: true });
});
app.post('/api/admin/monitor', auth, admin, (req, res) => {
  if (jobs.monitor === 'running') return res.json({ started: false, running: true });
  jobs.monitor = 'running'; runMonitor({ sources: req.body?.sources !== false, log: m => console.log('[monitor]', m) }).catch(e => kv.set('monitor.lastResult', { error: e.message })).finally(() => { jobs.monitor = null; });
  res.json({ started: true });
});
app.post('/api/admin/train', auth, admin, (req, res) => {
  if (jobs.train === 'running') return res.json({ started: false, running: true });
  jobs.train = 'running'; train({ log: m => console.log('[train]', m) }).then(() => { jobs.train = 'done'; }).catch(e => { jobs.train = 'error: ' + e.message; });
  res.json({ started: true });
});
app.get('/api/health', (req, res) => res.json({ ok: true, ...stats(), model: !!model(), llm: giga.enabled() }));

// ---------- страницы ----------
const WEB = path.join(ROOT, 'web');
const page = f => (req, res) => res.sendFile(path.join(WEB, f));
app.get('/', (req, res) => { const u = currentUser(req); if (!u) return res.redirect('/login'); if (!getCompany(u.id)) return res.redirect('/profile'); res.sendFile(path.join(WEB, 'app.html')); });
app.get('/favicon.ico', (req, res) => res.type('image/svg+xml').send('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#cc2222"/><path d="M4 12V4h4.2a2.1 2.1 0 0 1 1 3.9A2.2 2.2 0 0 1 8.4 12zm1.8-4.8h2a.8.8 0 0 0 0-1.6h-2zm0 3.2h2.3a.9.9 0 0 0 0-1.8H5.8z" fill="#fff"/></svg>'));
app.get('/login', page('login.html'));
app.get('/profile', (req, res) => currentUser(req) ? res.sendFile(path.join(WEB, 'profile.html')) : res.redirect('/login'));
app.get('/admin', (req, res) => { const u = currentUser(req); if (!u) return res.redirect('/login'); if (u.role !== 'admin') return res.redirect('/'); res.sendFile(path.join(WEB, 'admin.html')); });
app.use(express.static(WEB, { index: false, maxAge: '1h' }));
app.use('/api', (req, res) => res.status(404).json({ error: 'Нет такого метода' }));
app.use((err, req, res, next) => {
  const status = err.status || (err.code === 'LIMIT_FILE_SIZE' ? 413 : 500);
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? 'Внутренняя ошибка сервера' : err.message });
});

app.listen(cfg.port, () => {
  const s = stats();
  console.log(`Базис.Комплаенс: ${cfg.publicUrl}\n  база НПА: ${s.docs} актов, ${s.chunks} фрагментов · классификатор: ${model() ? 'обучен' : 'НЕ обучен (npm run train)'} · GigaChat: ${giga.enabled() ? cfg.gigachat.model : 'не настроен (режим цитат)'} · Jev: ${jev.enabled() ? cfg.jev.model : 'не подключён (локальный классификатор)'}`);
  if (!s.chunks) console.log('  ! база НПА пуста — выполните: npm run setup');
  warmup().catch(e => console.error('Модель эмбеддингов не загрузилась:', e.message));
  // плановый мониторинг изменений
  const tick = () => { const last = kv.get('monitor.lastRun'); if (!last || Date.now() - new Date(last) > cfg.monitorHours * 36e5) { jobs.monitor = 'running'; runMonitor({ log: m => console.log('[monitor]', m) }).catch(e => console.error('[monitor]', e.message)).finally(() => { jobs.monitor = null; }); } };
  if (s.chunks && cfg.monitorHours > 0) { setTimeout(tick, 5 * 60e3); setInterval(tick, 3600e3); }
});
