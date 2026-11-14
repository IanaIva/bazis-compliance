// Jev (TypeSafe System One) — внешняя модель решений без генерации текста: Noul (вероятность «да») и Choice (один из N).
// Используется, если задан JEV_API_KEY: (1) уверенность в применимости каждого требования к профилю компании,
// (2) маршрутизация вопроса чата к требованию чек-листа, (3) отбор новых публикаций, касающихся компании.
// Без ключа или при ошибке API сервис работает на локальном классификаторе. Название и ИНН компании в Jev не передаются.
import crypto from 'node:crypto';
import { cfg } from './config.js';
import { q, db } from './db.js';
import { REQUIREMENTS, NEGATIVES, INDUSTRIES, FLAGS, derive } from './catalog.js';

db.exec(`CREATE TABLE IF NOT EXISTS jev_scores (
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE, code TEXT NOT NULL, p REAL NOT NULL,
  profile_hash TEXT NOT NULL, model TEXT NOT NULL, at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (company_id, code))`);

export const enabled = () => !!cfg.jev.key;
export const usage = { calls: 0, input_tokens: 0, errors: 0, lastError: null };

export async function call(state, questions, { fetchImpl = fetch, retries = 3 } = {}) {
  for (let attempt = 1; ; attempt++) {
    let res, text;
    try {
      res = await fetchImpl(cfg.jev.url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cfg.jev.key },
        body: JSON.stringify({ state, model: cfg.jev.model, questions }), signal: AbortSignal.timeout(60000) });
      text = await res.text();
    } catch (e) { if (attempt >= retries) { usage.errors++; usage.lastError = 'сеть: ' + e.message; throw new Error('Jev: сеть — ' + e.message); } await new Promise(r => setTimeout(r, 1500 * attempt)); continue; }
    if ((res.status === 429 || res.status >= 500) && attempt < retries) { await new Promise(r => setTimeout(r, 2000 * attempt)); continue; }
    if (!res.ok) { usage.errors++; usage.lastError = `HTTP ${res.status}: ${text.slice(0, 200)}`; throw new Error(`Jev: ${res.status === 401 ? 'неверный ключ' : 'ошибка ' + res.status} ${text.slice(0, 200)}`); }
    const data = JSON.parse(text);
    usage.calls++; usage.input_tokens += data.usage?.input_tokens || 0;
    return data;
  }
}

// Описание компании для state: только признаки, влияющие на применимость
export function companyState(c) {
  const p = derive(c);
  return { company: {
    region: 'Москва', kind: INDUSTRIES.find(i => i.id === c.industry)?.name || c.industry, okved: c.okved || 'не указан',
    employees: +c.employees || 0, premises: c.premises === 'none' ? 'нет помещения, работа удалённо' : `${c.premises === 'own' ? 'собственное' : 'арендованное'} помещение ${c.area} м²`,
    features: FLAGS.filter(f => p[f.id]).map(f => f.name), absent: FLAGS.filter(f => !p[f.id]).map(f => f.name),
  } };
}
export const profileHash = c => crypto.createHash('sha1').update(JSON.stringify(companyState(c)) + cfg.jev.model).digest('hex').slice(0, 16);

const applQuestion = r => ({ type: 'noul',
  instructions: { question: 'Обязана ли компания `company` выполнять это обязательное требование?', note: 'Учитывай вид деятельности, наличие работников и помещения, перечисленные и отсутствующие особенности (`company.features`, `company.absent`).' },
  criteria: { true: `${r.t}. ${r.d}${r.why ? ' Условие применимости: ' + r.why + '.' : ''}`, false: 'Требование адресовано другому виду деятельности либо у компании нет нужного признака (нет работников, помещения, таких товаров или услуг).' } });

// Батарея Noul: одно обращение — все требования каталога (и «чужие» требования для контроля)
export async function scoreCompany(company, opts) {
  const items = [...REQUIREMENTS, ...NEGATIVES], questions = Object.fromEntries(items.map(r => [r.code, applQuestion(r)]));
  const data = await call(companyState(company), questions, opts), hash = profileHash(company), out = {};
  db.exec('BEGIN');
  try {
    q.run('DELETE FROM jev_scores WHERE company_id = ?', company.id);
    const ins = db.prepare('INSERT INTO jev_scores (company_id, code, p, profile_hash, model) VALUES (?,?,?,?,?)');
    for (const r of items) { const p = data.answers?.[r.code]?.noul; if (typeof p === 'number') { ins.run(company.id, r.code, p, hash, data.model || cfg.jev.model); out[r.code] = p; } }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return out;
}

// Сохранённые оценки для текущего профиля (если профиль менялся — оценки устарели и не используются)
export function scoresFor(company) {
  if (!enabled() || !company.id) return null;
  const rows = q.all('SELECT code, p FROM jev_scores WHERE company_id = ? AND profile_hash = ?', company.id, profileHash(company));
  return rows.length ? new Map(rows.map(r => [r.code, r.p])) : null;
}
const pending = new Set();
export function ensureScores(company) {
  if (!enabled() || !company.id || pending.has(company.id) || scoresFor(company)) return;
  pending.add(company.id);
  scoreCompany(company).catch(e => console.error('[jev]', e.message)).finally(() => pending.delete(company.id));
}

// Choice: к какому требованию чек-листа относится вопрос; Noul: вопрос вообще про обязанности бизнеса?
export async function routeQuestion(question, reqs, opts) {
  const criteria = Object.fromEntries(reqs.map(r => [r.code, { what: `${r.s}: ${r.t}` }]));
  criteria.no_match = { what: 'вопрос не относится ни к одному из перечисленных требований' };
  const data = await call({ question }, {
    req: { type: 'choice', instructions: 'К какому обязательному требованию относится вопрос `question` владельца бизнеса?', criteria },
    on_topic: { type: 'noul', instructions: 'Вопрос `question` — про обязанности бизнеса, требования закона, проверки, штрафы или документы компании?', criteria: { true: 'вопрос о правовых требованиях к бизнесу', false: 'бытовой, развлекательный или иной посторонний вопрос' } },
  }, { retries: 1, ...opts });
  const a = data.answers?.req || {}, code = a.choice && a.choice !== 'no_match' ? a.choice : null;
  return { code, p: code ? a.probabilities?.[code] ?? 0 : 0, confidence: a.confidence ?? 0, onTopic: data.answers?.on_topic?.noul ?? null };
}

// Noul по каждой новой публикации: касается ли акт обязанностей компании
export async function scorePublications(company, pubs, opts) {
  if (!pubs.length) return [];
  const questions = Object.fromEntries(pubs.map((f, i) => ['p' + i, { type: 'noul', instructions: 'Меняет ли этот опубликованный нормативный акт обязанности компании `company` или требования, которые она должна соблюдать?',
    criteria: { true: f.title.slice(0, 600), false: 'акт адресован другим отраслям, органам власти, бюджетной сфере или носит кадровый, организационный характер' } }]));
  const data = await call(companyState(company), questions, opts);
  return pubs.map((f, i) => ({ f, s: data.answers?.['p' + i]?.noul ?? 0 }));
}

export async function ping() {
  if (!enabled()) return { ok: false, reason: 'ключ не задан' };
  try { const d = await call({ text: 'проверка связи' }, { ok: { type: 'noul', instructions: 'В `text` написано «проверка связи»?' } }, { retries: 1 }); return { ok: true, model: d.model || cfg.jev.model }; }
  catch (e) { return { ok: false, reason: e.message }; }
}
