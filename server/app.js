import express from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { cfg, ROOT } from './config.js';
import * as sb from './supabase.js';
import * as kv from './kv.js';
import { INDUSTRIES, FLAGS, industryByOkved, byCode, CATALOG, derive, ROLES, PERIODS, assigneeRole } from './catalog.js';
import { dashboard, getCompany, companyReqs, setStep, ntfSettings, NTF_DEFAULT } from './service.js';
import * as org from './org.js';
import * as team from './team.js';
import * as onboarding from './onboarding.js';
import { ask } from './rag.js';
import { search, chunkById, sourceChunks, lawRefs, invalidate, stats } from './search.js';
import { model, train, explain } from './classifier.js';
import { ingestFile } from './ingest.js';
import { runMonitor, sendEmail } from './monitor.js';
import { warmup } from './embed.js';
import * as giga from './gigachat.js';
import * as jev from './jev.js';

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
async function startSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  await sb.insert('sessions', { token, user_id: Number(userId), expires: new Date(Date.now() + 30 * 864e5).toISOString() }, { prefer: 'return=minimal' });
  res.cookie('bz_sid', token, { httpOnly: true, sameSite: 'lax', maxAge: 30 * 864e5, secure: cfg.publicUrl.startsWith('https') });
}
async function currentUser(req) {
  const t = cookies(req).bz_sid; if (!t) return null;
  const s = await sb.one(`sessions?select=expires,users(*)&token=eq.${encodeURIComponent(t)}`);
  if (!s || new Date(s.expires) <= new Date()) return null;
  return s.users || null;
}
const auth = H(async (req, res, next) => { req.user = await currentUser(req); if (!req.user) return next(fail(401, 'Требуется вход')); next(); });
const withCompany = H(async (req, res, next) => { req.company = await getCompany(req.user.id); if (!req.company) return next(fail(409, 'Сначала заполните профиль компании')); next(); });
const admin = (req, res, next) => req.user.role === 'admin' ? next() : next(fail(403, 'Только для администратора'));
const ownerOnly = (req, res, next) => (req.company?.member_role || 'owner') === 'owner' ? next() : next(fail(403, 'Действие доступно собственнику компании'));
const managerOnly = (req, res, next) => team.canManage(req.company?.member_role || 'owner') ? next() : next(fail(403, 'Недостаточно прав'));
const hits = new Map();
const limit = (name, max, perMs) => (req, res, next) => {
  const k = name + ':' + (req.user?.id || req.ip), now = Date.now(), arr = (hits.get(k) || []).filter(t => now - t < perMs);
  if (arr.length >= max) return next(fail(429, 'Слишком много запросов, попробуйте чуть позже')); arr.push(now); hits.set(k, arr); next();
};
// Параметры фильтрации требований из query: scope, period, status, role, group, q.
const filterOpts = q => ({
  scope: ['all', 'mine', 'team'].includes(q.scope) ? q.scope : 'all',
  period: ['all', 'year', 'quarter', 'month'].includes(q.period) ? q.period : 'all',
  status: ['all', 'open', 'done', 'risk'].includes(q.status) ? q.status : 'all',
  role: String(q.role || '').slice(0, 20),
  group: q.group === undefined || q.group === '' ? null : (Number.isFinite(+q.group) ? +q.group : null),
  q: String(q.q || '').slice(0, 100),
});

// ---------- учётные записи ----------
app.post('/api/auth/register', limit('reg', 10, 3600e3), H(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase(), password = String(req.body.password || ''), name = String(req.body.name || '').trim().slice(0, 80);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw fail(400, 'Укажите корректный e-mail');
  if (password.length < 8) throw fail(400, 'Пароль — не короче 8 символов');
  if (await sb.one(`users?select=id&email=eq.${encodeURIComponent(email)}`)) throw fail(409, 'Такой e-mail уже зарегистрирован — войдите');
  const first = !(await sb.one('users?select=id&limit=1')), role = first || email === cfg.adminEmail ? 'admin' : 'user';
  const [created] = await sb.insert('users', { email, pass: hashPass(password), name, role });
  await startSession(res, created.id); res.json({ ok: true, role });
}));
app.post('/api/auth/login', limit('login', 12, 600e3), H(async (req, res) => {
  const u = await sb.one(`users?select=*&email=eq.${encodeURIComponent(String(req.body.email || '').trim().toLowerCase())}`);
  if (!u || !checkPass(String(req.body.password || ''), u.pass)) throw fail(401, 'Неверный e-mail или пароль');
  await startSession(res, u.id); res.json({ ok: true, hasCompany: !!(await getCompany(u.id)) });
}));
app.post('/api/auth/logout', H(async (req, res) => { const t = cookies(req).bz_sid; if (t) await sb.remove('sessions', `token=eq.${encodeURIComponent(t)}`); res.clearCookie('bz_sid'); res.json({ ok: true }); }));

// ---------- профиль компании ----------
app.get('/api/meta', (req, res) => res.json({ industries: INDUSTRIES.map(({ id, name, hint, pop }) => ({ id, name, hint: hint || '', pop: pop ?? 0 })), flags: FLAGS, roles: ROLES, periods: PERIODS, dadata: org.enabled() }));
app.get('/api/okved/:code', (req, res) => res.json({ industry: industryByOkved(req.params.code) }));
app.get('/api/inn/:inn', auth, limit('inn', 20, 3600e3), H(async (req, res) => {
  const r = await org.lookupByInn(req.params.inn, { fresh: req.query.fresh === '1' });
  if (r.error) throw fail(r.status || 502, r.error);
  const main = r.main || r.items[0];
  const inds = [...new Set(org.okvedList(main).map(c => industryByOkved(c)).filter(Boolean))];
  res.json({ ...main, items: r.items, industries: inds, industry: inds[0] || 'office', cached: !!r.cached });
}));
app.get('/api/company', auth, H(async (req, res) => { const c = await getCompany(req.user.id); res.json(c ? { ...c, flags: c.flags || {} } : null); }));
app.put('/api/company', auth, H(async (req, res) => {
  const b = req.body || {}, name = String(b.name || '').trim().slice(0, 120), innRaw = String(b.inn || '').replace(/\D/g, ''), okved = String(b.okved || '').trim().slice(0, 12);
  if (!name) throw fail(400, 'Укажите название компании');
  let inn = '';
  if (innRaw) { const v = org.validateInn(innRaw); if (!v.ok) throw fail(400, v.reason); inn = v.inn; }
  let ogrn = '';
  if (b.ogrn) { const v = org.validateOgrn(b.ogrn); if (!v.ok) throw fail(400, v.reason); ogrn = v.ogrn; }
  if (okved && !/^\d{2}(\.\d{1,2}){0,2}$/.test(okved)) throw fail(400, 'ОКВЭД — в формате 56.10');
  const extra = (Array.isArray(b.okved_extra) ? b.okved_extra : []).map(x => String(x).trim()).filter(x => /^\d{2}(\.\d{1,2}){0,2}$/.test(x)).slice(0, 20);
  const industry = INDUSTRIES.some(i => i.id === b.industry) ? b.industry : industryByOkved(okved);
  if (!industry) throw fail(400, 'Выберите вид деятельности');
  const premises = ['rent', 'own', 'none'].includes(b.premises) ? b.premises : 'rent';
  const employees = Math.max(0, Math.min(100000, Math.round(+b.employees || 0))), area = premises === 'none' ? 0 : Math.max(0, Math.min(1e6, Math.round(+b.area || 0)));
  const flags = {}; for (const f of FLAGS) flags[f.id] = !!b.flags?.[f.id];
  const patch = {
    name, inn, ogrn, okved, okved_extra: extra, industry, role: String(b.role || 'Владелец').slice(0, 40),
    employees, area, premises, flags, updated_at: new Date().toISOString(),
    legal_form: String(b.legal_form || '').slice(0, 40),
    registered_at: /^\d{4}-\d{2}-\d{2}$/.test(String(b.registered_at || '')) ? String(b.registered_at) : null,
    address: String(b.address || '').slice(0, 300), status: String(b.status || '').slice(0, 40),
  };
  if (b.dadata_raw && typeof b.dadata_raw === 'object' && JSON.stringify(b.dadata_raw).length < 20000) patch.dadata_raw = b.dadata_raw;
  const existing = await getCompany(req.user.id);
  if (existing) {
    if ((existing.member_role || 'owner') !== 'owner') throw fail(403, 'Профиль компании редактирует собственник');
    await sb.update('companies', `id=eq.${Number(existing.id)}`, patch);
    await team.logEvent(existing.id, req.user.id, 'profile.updated');
  } else {
    const [c] = await sb.insert('companies', { user_id: Number(req.user.id), ...patch, onboarding: { v: 1, status: 'pending', step: 0, done: [], skipped: [] } });
    await team.setOwner(c.id, req.user.id);
    await team.logEvent(c.id, req.user.id, 'company.created');
  }
  const comp = await getCompany(req.user.id), role = comp.member_role || 'owner';
  const { on } = await companyReqs(comp, { viewerId: req.user.id, viewerRole: role });
  jev.ensureScores(comp);
  res.json({ ok: true, applicable: on.length, company: comp, onboarding: onboarding.view(await onboarding.load(comp, role, req.user.id), role, comp) });
}));

// ---------- онбординг ----------
app.get('/api/onboarding', auth, withCompany, H(async (req, res) => {
  const role = req.company.member_role || 'owner';
  res.json(onboarding.view(await onboarding.load(req.company, role, req.user.id), role, req.company));
}));
app.put('/api/onboarding', auth, withCompany, H(async (req, res) => {
  const role = req.company.member_role || 'owner';
  const next = onboarding.apply(await onboarding.load(req.company, role, req.user.id), req.body || {}, role, req.company);
  res.json(onboarding.view(await onboarding.save(req.company, role, req.user.id, next), role, req.company));
}));

// ---------- компании и команда ----------
app.get('/api/companies', auth, H(async (req, res) => res.json(await team.companiesOf(req.user.id))));
app.post('/api/companies/:id/select', auth, H(async (req, res) => {
  const r = await team.selectCompany(req.user.id, req.params.id);
  if (r.error) throw fail(r.status, r.error);
  res.json(r);
}));
app.get('/api/team', auth, withCompany, managerOnly, H(async (req, res) => res.json({
  members: await team.members(req.company.id), invites: await team.invites(req.company.id), roles: ROLES, role: req.company.member_role || 'owner',
})));
app.post('/api/team/invites', auth, withCompany, ownerOnly, limit('invite', 10, 3600e3), H(async (req, res) => {
  const r = await team.createInvite(req.company.id, req.body?.email, String(req.body?.role || 'hr'), req.user.id);
  if (r.error) throw fail(r.status, r.error);
  let emailed = false;
  if (cfg.smtp) {
    const rn = ROLES.find(x => x.id === r.role)?.name || r.role;
    try {
      await sendEmail(r.email, `Приглашение в «${req.company.name}» — Базис.Комплаенс`,
        `${req.user.name || 'Собственник'} приглашает вас в «${req.company.name}» в сервисе Базис.Комплаенс.\n\nРоль: ${rn}\nСсылка для входа: ${r.link}\nСсылка действует ${cfg.inviteTtlDays} дн.`);
      emailed = true;
    } catch (_) { /* письмо не ушло — ссылку вернём в ответе */ }
  }
  res.json({ ...r, emailed });
}));
app.delete('/api/team/invites/:id', auth, withCompany, ownerOnly, H(async (req, res) => res.json(await team.revokeInvite(req.company.id, req.params.id))));
app.patch('/api/team/members/:userId', auth, withCompany, ownerOnly, H(async (req, res) => {
  const r = await team.changeRole(req.company.id, req.params.userId, String(req.body?.role || ''));
  if (r.error) throw fail(r.status, r.error);
  res.json(r);
}));
app.delete('/api/team/members/:userId', auth, withCompany, ownerOnly, H(async (req, res) => {
  const r = await team.removeMember(req.company.id, req.params.userId, req.user.id);
  if (r.error) throw fail(r.status, r.error);
  res.json(r);
}));
app.get('/api/invites/:token', H(async (req, res) => {
  const inv = await team.inviteByToken(req.params.token);
  if (!inv) throw fail(404, 'Приглашение не найдено');
  const [name, host] = String(inv.email).split('@');
  res.json({ email: host ? name.slice(0, 1) + '***@' + host : '***', role: inv.role, status: inv.status, expires: inv.expires_at, company: inv.companies?.name || '' });
}));
app.post('/api/invites/:token/accept', auth, H(async (req, res) => {
  const r = await team.acceptInvite(req.params.token, req.user);
  if (r.error) throw fail(r.status, r.error);
  res.json(r);
}));

// ---------- рабочий стол ----------
app.get('/api/bootstrap', auth, withCompany, H(async (req, res) => res.json(await dashboard(req.user, req.company, filterOpts(req.query)))));
app.get('/api/requirements', auth, withCompany, H(async (req, res) => {
  const d = await dashboard(req.user, req.company, filterOpts(req.query));
  res.json({ items: d.view, counts: d.counts, filters: d.filters, team: d.team, role: d.user.memberRole });
}));
app.post('/api/requirements/:code/steps', auth, withCompany, H(async (req, res) => {
  const role = req.company.member_role || 'owner';
  const { on } = await companyReqs(req.company, { viewerId: req.user.id, viewerRole: role });
  const item = on.find(x => x.code === req.params.code);
  if (!item) throw fail(404, 'Требование не применимо к компании');
  if (!item.mine) throw fail(403, 'Требование назначено другому сотруднику');
  res.json({ done: await setStep(req.company, req.params.code, +req.body.j, !!req.body.v) });
}));
app.patch('/api/requirements/:code/assignee', auth, withCompany, managerOnly, H(async (req, res) => {
  const code = String(req.params.code), r = byCode.get(code);
  if (!r) throw fail(404, 'Нет такого требования');
  const uid = req.body?.userId ? Number(req.body.userId) : null, role = req.body?.role ? String(req.body.role) : null;
  if (role && !team.isRole(role)) throw fail(400, 'Недопустимая роль');
  if (uid) { const m = await team.membership(req.company.id, uid); if (!m) throw fail(400, 'Участник не найден'); }
  const cur = await sb.one(`req_state?select=steps&company_id=eq.${Number(req.company.id)}&code=eq.${encodeURIComponent(code)}`);
  await sb.insert('req_state', {
    company_id: Number(req.company.id), code, steps: cur?.steps || [],
    assignee_user_id: uid, assignee_role: role, assign_src: uid || role ? 'manual' : 'auto',
    assigned_by: Number(req.user.id), assigned_at: new Date().toISOString(),
  }, { prefer: 'resolution=merge-duplicates,return=minimal' });
  await team.logEvent(req.company.id, req.user.id, 'assignee.set', code, { userId: uid, role });
  res.json({ ok: true, assigneeUserId: uid, assigneeRole: role || assigneeRole(r) });
}));
app.get('/api/requirements/:code/explain', auth, withCompany, H(async (req, res) => {
  const r = byCode.get(String(req.params.code));
  if (!r) throw fail(404, 'Нет такого требования');
  res.json(explain(derive(req.company), r.code) || { available: false });
}));
app.get('/api/requirements/:code/source', auth, withCompany, H(async (req, res) => {
  const r = byCode.get(req.params.code); if (!r?.doc) return res.json({ chunks: [] });
  res.json({ chunks: await sourceChunks(r.doc, lawRefs(r.law), model()?.embByCode.get(r.code)) });
}));
app.post('/api/ask', auth, withCompany, limit('ask', 30, 600e3), H(async (req, res) => {
  const question = String(req.body.q || '').trim().slice(0, 500); if (question.length < 3) throw fail(400, 'Задайте вопрос');
  const { on, profile } = await companyReqs(req.company), r = await ask(req.company, profile, on, question);
  await sb.insert('chats', { company_id: Number(req.company.id), question, answer: r.answer, citations: r.citations.map(c => ({ id: c.id, label: c.label })), mode: r.mode, ms: r.ms }, { prefer: 'return=minimal' });
  res.json(r);
}));
app.get('/api/search', auth, limit('search', 60, 600e3), H(async (req, res) => {
  const hitsList = await search(String(req.query.q || '').slice(0, 300), { k: 10 });
  res.json(hitsList.map(h => ({ id: h.id, doc: h.doc.short, ref: h.ref, heading: h.heading, text: h.text, url: h.doc.source_url })));
}));
app.get('/api/chunk/:id', auth, H(async (req, res, next) => { const c = await chunkById(+req.params.id); c ? res.json(c) : next(fail(404, 'Фрагмент не найден')); }));

// ---------- уведомления и заявки ----------
app.put('/api/notifications/settings', auth, withCompany, ownerOnly, H(async (req, res) => {
  const b = req.body || {}, s = { on: !!b.on, kinds: {}, ch: {}, email: String(b.email || '').trim().slice(0, 120), freq: b.freq === 'week' ? 'week' : 'now' };
  for (const k of Object.keys(NTF_DEFAULT.kinds)) s.kinds[k] = !!b.kinds?.[k];
  for (const k of Object.keys(NTF_DEFAULT.ch)) s.ch[k] = !!b.ch?.[k];
  if (s.ch.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.email)) throw fail(400, 'Укажите e-mail для уведомлений');
  await sb.insert('notif_settings', { company_id: Number(req.company.id), data: s }, { prefer: 'resolution=merge-duplicates,return=minimal' });
  res.json({ ntf: await ntfSettings(req.company.id, req.user.email), smtp: !!cfg.smtp });
}));
app.post('/api/notifications/read', auth, withCompany, H(async (req, res) => { await sb.update('notifications', `company_id=eq.${Number(req.company.id)}&read_at=is.null`, { read_at: new Date().toISOString() }); res.json({ ok: true }); }));
app.post('/api/bank/apply', auth, withCompany, ownerOnly, H(async (req, res) => {
  const { on } = await companyReqs(req.company), codes = new Set((req.body.codes || []).map(String));
  const items = on.filter(r => codes.has(r.code) && r.cost > 0 && !r.done.every(Boolean)).map(r => ({ code: r.code, s: r.s, cost: r.cost }));
  if (!items.length) throw fail(400, 'Выберите хотя бы одно требование с затратами');
  const total = items.reduce((a, i) => a + i.cost, 0), number = 'BZ-' + String(Date.now()).slice(-6);
  await sb.insert('bank_apps', { company_id: Number(req.company.id), number, items, total, product: req.body.product === 'loan' ? 'loan' : 'card', insurance: req.body.insurance ? 1 : 0 }, { prefer: 'return=minimal' });
  res.json({ number, total });
}));

// ---------- администрирование ----------
// согласие Jev с экспертными правилами по всем компаниям: доля пар «компания × требование», где оценка Jev (порог 0.5) совпала с правилом
async function jevAgreement() {
  let n = 0, same = 0, fp = 0, fn = 0;
  for (const c of await sb.select('companies?select=*')) { const js = await jev.scoresFor(c); if (!js) continue; const p = derive(c);
    for (const r of CATALOG) { const v = js.get(r.code); if (typeof v !== 'number') continue; const rule = !!r.rule(p), yes = v >= .5; n++; if (rule === yes) same++; else if (yes) fp++; else fn++; } }
  return n ? { pairs: n, agree: same / n, jevOnly: fp, ruleOnly: fn } : null;
}
const upload = multer({ dest: cfg.uploadDir, limits: { fileSize: 40 * 1024 * 1024 } });
const jobs = { monitor: null, train: null };
app.get('/api/admin/status', auth, admin, H(async (req, res) => res.json({
  docs: await sb.select('documents?select=id,code,short,title,authority,origin,chunk_count,edition_note,valid_until,source_url,fetched_at,checked_at&order=origin.desc,short.asc'),
  stats: await stats(), model: model()?.info || null, gigachat: await giga.ping(), smtp: !!cfg.smtp, jev: { ...(await jev.ping()), usage: jev.usage, agreement: await jevAgreement() },
  monitor: { lastRun: await kv.get('monitor.lastRun'), last: await kv.get('monitor.lastResult'), running: jobs.monitor === 'running', intervalHours: cfg.monitorHours },
  training: jobs.train, users: await sb.count('users'), companies: await sb.count('companies'),
  chats: await sb.select('chats?select=question,mode,ms,created_at&order=id.desc&limit=10'),
  changes: (await sb.select('doc_changes?select=detected_at,added,removed,refs,documents(short)&order=id.desc&limit=10')).map(c => ({ short: c.documents?.short, detected_at: c.detected_at, added: c.added, removed: c.removed, refs: c.refs })),
})));
app.post('/api/admin/upload', auth, admin, upload.single('file'), H(async (req, res) => {
  if (!req.file) throw fail(400, 'Файл не получен');
  const name = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
  try { const r = await ingestFile(req.file.path, { name, title: String(req.body.title || '').trim() || undefined }); invalidate(); res.json({ ok: true, chunks: r.chunks, changed: r.changed, name }); }
  finally { fs.rm(req.file.path, () => {}); }
}));
app.delete('/api/admin/docs/:id', auth, admin, H(async (req, res, next) => {
  const id = +req.params.id, d = await sb.one(`documents?select=origin&id=eq.${id}`); if (!d) return next(fail(404, 'Документ не найден'));
  if (d.origin !== 'upload') return next(fail(400, 'Удалять можно только загруженные вами документы'));
  await sb.remove('documents', `id=eq.${id}`); invalidate(); res.json({ ok: true });
}));
app.post('/api/admin/monitor', auth, admin, (req, res) => {
  if (jobs.monitor === 'running') return res.json({ started: false, running: true });
  jobs.monitor = 'running'; runMonitor({ sources: req.body?.sources !== false, log: m => console.log('[monitor]', m) }).catch(async e => { await kv.set('monitor.lastResult', { error: e.message }); }).finally(() => { jobs.monitor = null; });
  res.json({ started: true });
});
app.post('/api/admin/train', auth, admin, (req, res) => {
  if (jobs.train === 'running') return res.json({ started: false, running: true });
  jobs.train = 'running'; train({ log: m => console.log('[train]', m) }).then(() => { jobs.train = 'done'; }).catch(e => { jobs.train = 'error: ' + e.message; });
  res.json({ started: true });
});
app.get('/api/health', H(async (req, res) => res.json({ ok: true, ...(await stats()), model: !!model(), llm: giga.enabled() })));

// ---------- страницы ----------
const WEB = path.join(ROOT, 'web');
const page = f => (req, res) => res.sendFile(path.join(WEB, f));
// Гость видит лендинг (ДЗ № 4, этап 1); вошедший пользователь — рабочий стол.
app.get('/', H(async (req, res) => {
  const u = await currentUser(req);
  if (!u) return res.sendFile(path.join(WEB, 'landing.html'));
  if (!(await getCompany(u.id))) return res.redirect('/profile');
  res.sendFile(path.join(WEB, 'app.html'));
}));
app.get('/landing', page('landing.html'));
// Интерактивный прототип из ДЗ № 3 — без входа, данные в браузере.
app.get('/demo', (req, res) => {
  const f = path.join(ROOT, 'docs', 'Базис_Комплаенс_прототип_v3.html');
  if (!fs.existsSync(f)) return res.redirect('/login');
  res.sendFile(f);
});
app.get('/favicon.ico', (req, res) => res.type('image/svg+xml').send('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#cc2222"/><path d="M4 12V4h4.2a2.1 2.1 0 0 1 1 3.9A2.2 2.2 0 0 1 8.4 12zm1.8-4.8h2a.8.8 0 0 0 0-1.6h-2zm0 3.2h2.3a.9.9 0 0 0 0-1.8H5.8z" fill="#fff"/></svg>'));
app.get('/login', page('login.html'));
app.get('/profile', H(async (req, res) => (await currentUser(req)) ? res.sendFile(path.join(WEB, 'profile.html')) : res.redirect('/login')));
app.get('/invite', page('invite.html'));
app.get('/admin', H(async (req, res) => { const u = await currentUser(req); if (!u) return res.redirect('/login'); if (u.role !== 'admin') return res.redirect('/'); res.sendFile(path.join(WEB, 'admin.html')); }));
app.use(express.static(WEB, { index: false, maxAge: '1h' }));
app.use('/api', (req, res) => res.status(404).json({ error: 'Нет такого метода' }));
app.use((err, req, res, next) => {
  const status = err.status || (err.code === 'LIMIT_FILE_SIZE' ? 413 : 500);
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? 'Внутренняя ошибка сервера' : err.message });
});

app.listen(cfg.port, async () => {
  const s = await stats();
  console.log(`Базис.Комплаенс: ${cfg.publicUrl}\n  база НПА: ${s.docs} актов, ${s.chunks} фрагментов · классификатор: ${model() ? 'обучен' : 'НЕ обучен (npm run train)'} · GigaChat: ${giga.enabled() ? cfg.gigachat.model : 'не настроен (режим цитат)'} · Jev: ${jev.enabled() ? cfg.jev.model : 'не подключён (локальный классификатор)'}`);
  if (!s.chunks) console.log('  ! база НПА пуста — выполните: npm run setup');
  warmup().catch(e => console.error('Модель эмбеддингов не загрузилась:', e.message));
  // плановый мониторинг изменений
  const tick = async () => { const last = await kv.get('monitor.lastRun'); if (!last || Date.now() - new Date(last) > cfg.monitorHours * 36e5) { jobs.monitor = 'running'; runMonitor({ log: m => console.log('[monitor]', m) }).catch(e => console.error('[monitor]', e.message)).finally(() => { jobs.monitor = null; }); } };
  if (s.chunks && cfg.monitorHours > 0) { setTimeout(tick, 5 * 60e3); setInterval(tick, 3600e3); }
});
