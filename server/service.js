// Сборка персональных данных для интерфейса: перечень требований, статусы чек-листа, сроки, уведомления.
import { q, kv } from './db.js';
import { GROUPS, INDUSTRIES, FLAGS, byCode } from './catalog.js';
import { applicability, model } from './classifier.js';
import { stats } from './search.js';
import { cfg } from './config.js';
import * as giga from './gigachat.js';
import * as jev from './jev.js';

export const NTF_DEFAULT = { on: false, kinds: { law: true, due: true, newreq: true, bank: false }, ch: { app: true, email: false }, email: '', freq: 'now' };
export const getCompany = userId => q.get('SELECT * FROM companies WHERE user_id = ?', userId);
export function ntfSettings(companyId, email = '') {
  const r = q.get('SELECT json FROM notif_settings WHERE company_id = ?', companyId);
  const s = r ? JSON.parse(r.json) : {};
  return { ...NTF_DEFAULT, ...s, kinds: { ...NTF_DEFAULT.kinds, ...s.kinds }, ch: { ...NTF_DEFAULT.ch, ...s.ch }, email: s.email || email };
}
const docMeta = () => new Map(q.all('SELECT code, short, title, source_url, edition_note, valid_until, checked_at FROM documents').map(d => [d.code, d]));

// Применимые требования компании (в порядке: группа → риск → уверенность модели)
export function companyReqs(company) {
  const { profile, items, threshold } = applicability(company);
  const st = new Map(q.all('SELECT code, steps FROM req_state WHERE company_id = ?', company.id).map(r => [r.code, JSON.parse(r.steps)]));
  const docs = docMeta();
  // если подключён Jev и для текущего профиля есть его оценки — уверенность берём у него, иначе у локальной модели
  const js = jev.scoresFor(company), src = js ? 'jev' : 'local', thr = js ? .5 : threshold;
  if (js) for (const i of items) { const v = js.get(i.r.code); i.p = typeof v === 'number' ? v : i.p; }
  const on = items.filter(i => i.rule && !i.r.negative).map(({ r, p }) => {
    const saved = st.get(r.code) || [], d = r.doc ? docs.get(r.doc) : null;
    return { code: r.code, g: r.g, t: r.t, s: r.s, law: r.law, d: r.d, agency: r.agency, why: r.why, sev: r.sev, p: p ?? 1, lowConf: p != null && p < thr,
      steps: r.steps, done: r.steps.map((_, j) => !!saved[j]), fine: r.fine || '', fineMax: r.fineMax || 0, art: r.art || '',
      cost: r.cost ? (r.per === 'emp' ? r.cost * Math.max(1, company.employees) : r.cost) : 0, costn: r.costn || '',
      doc: r.doc, docShort: d?.short || '', url: d?.source_url || '', docNote: d?.edition_note || '', inBase: !!d, due: r.due || null, dueNote: r.dueNote || '' };
  }).sort((a, b) => a.g - b.g || (a.sev === 'risk' ? 0 : 1) - (b.sev === 'risk' ? 0 : 1) || b.p - a.p);
  const off = items.filter(i => !i.rule).map(({ r, p }) => ({ g: r.g, t: r.t, p: p ?? 0, negative: !!r.negative }));
  return { profile, on, off, threshold: thr, docs, src };
}

const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const nextYearly = md => { const today = localDate(), y = +today.slice(0, 4); return `${y}-${md}` >= today ? `${y}-${md}` : `${y + 1}-${md}`; };
export function deadlines(reqs, docs) {
  const out = [], today = localDate(), seen = new Set();
  for (const r of reqs) {
    const d = r.doc && docs.get(r.doc);
    if (d?.valid_until && d.valid_until >= today && !seen.has(d.code)) { seen.add(d.code); out.push({ date: d.valid_until, title: d.short, note: 'срок действия акта — следим за продлением или заменой', code: r.code, key: 'valid:' + d.code + ':' + d.valid_until }); }
    if (r.due?.startsWith('yearly:') && !r.done.every(Boolean)) { const date = nextYearly(r.due.slice(7)); out.push({ date, title: r.s, note: r.dueNote, code: r.code, key: 'due:' + r.code + ':' + date }); }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

export function dashboard(user, company) {
  jev.ensureScores(company);
  const { on, off, threshold, docs, profile, src } = companyReqs(company), m = model(), st = stats();
  const groups = GROUPS.map(g => ({ ...g, na: off.filter(o => o.g === g.id).sort((a, b) => a.negative - b.negative || b.p - a.p).slice(0, 5).map(o => o.t) }));
  const notifications = q.all('SELECT id, kind, title, body, todo, req_code, url, created_at, read_at FROM notifications WHERE company_id = ? ORDER BY id DESC LIMIT 20', company.id);
  const lastChange = q.get('SELECT c.detected_at, d.short, c.added, c.removed FROM doc_changes c JOIN documents d ON d.id = c.doc_id ORDER BY c.id DESC LIMIT 1');
  const bank = q.get('SELECT number, total, created_at FROM bank_apps WHERE company_id = ? ORDER BY id DESC LIMIT 1', company.id);
  return {
    user: { email: user.email, name: user.name, role: user.role },
    company: { ...company, flags: JSON.parse(company.flags || '{}'), industryName: INDUSTRIES.find(i => i.id === company.industry)?.name || '' },
    groups, reqs: on, greys: off.map(o => +o.p.toFixed(3)),
    stats: { docs: st.docs, chunks: st.chunks, catalog: on.length + off.length, threshold, classifier: src, jev: jev.enabled() ? cfg.jev.model : null, disagree: on.filter(r => r.lowConf).length, model: m?.info || null, checkedAt: kv.get('monitor.lastRun'), lastChange,
      llm: giga.enabled() ? cfg.gigachat.model : null, smtp: !!cfg.smtp },
    deadlines: deadlines(on, docs).slice(0, 5),
    notifications, ntf: ntfSettings(company.id, user.email), bank,
    meta: { industries: INDUSTRIES, flags: FLAGS },
  };
}

export function setStep(company, code, j, v) {
  const r = byCode.get(code); if (!r || r.negative || j < 0 || j >= r.steps.length) throw Object.assign(new Error('Нет такого шага'), { status: 400 });
  const cur = q.get('SELECT steps FROM req_state WHERE company_id = ? AND code = ?', company.id, code);
  const steps = r.steps.map((_, i) => !!(cur ? JSON.parse(cur.steps)[i] : false)); steps[j] = !!v;
  q.run(`INSERT INTO req_state (company_id, code, steps, updated_at) VALUES (?,?,?,datetime('now')) ON CONFLICT(company_id, code) DO UPDATE SET steps = excluded.steps, updated_at = excluded.updated_at`, company.id, code, JSON.stringify(steps));
  return steps;
}
