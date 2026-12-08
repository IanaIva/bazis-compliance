// Сборка персональных данных для интерфейса: перечень требований, статусы чек-листа, сроки, уведомления.
// Данные лежат в Supabase: компании и прогресс — реляционные таблицы, акты — таблица documents.
import * as sb from './supabase.js';
import * as kv from './kv.js';
import { GROUPS, INDUSTRIES, FLAGS, byCode, assigneeRole, ROLES, PERIODS } from './catalog.js';
import * as team from './team.js';
import * as onboarding from './onboarding.js';
import { applicability, model } from './classifier.js';
import { stats } from './search.js';
import { cfg } from './config.js';
import * as giga from './gigachat.js';
import * as jev from './jev.js';

export const NTF_DEFAULT = { on: false, kinds: { law: true, due: true, newreq: true, bank: false }, ch: { app: true, email: false }, email: '', freq: 'now' };
// Компания определяется через членство (см. server/team.js); старые записи поддерживаются запасным путём.
export { getCompany } from './team.js';

export async function ntfSettings(companyId, email = '') {
  const r = await sb.one(`notif_settings?select=data&company_id=eq.${Number(companyId)}`);
  const s = r?.data || {};
  return { ...NTF_DEFAULT, ...s, kinds: { ...NTF_DEFAULT.kinds, ...s.kinds }, ch: { ...NTF_DEFAULT.ch, ...s.ch }, email: s.email || email };
}

const docMeta = async () => new Map((await sb.select('documents?select=code,short,title,source_url,edition_note,valid_until,checked_at'))
  .map(d => [d.code, d]));

// Применимые требования компании (в порядке: группа → риск → уверенность модели).
// opts.viewerId / opts.viewerRole — кто смотрит: от этого зависит пометка «моё» и фильтры.
export async function companyReqs(company, opts = {}) {
  const { profile, items, threshold } = applicability(company);
  const rows = await sb.select(`req_state?select=code,steps,assignee_user_id,assignee_role,assign_src&company_id=eq.${Number(company.id)}`);
  const st = new Map(rows.map(r => [r.code, r]));
  const docs = await docMeta();
  // если подключён Jev и для текущего профиля есть его оценки — уверенность берём у него, иначе у локальной модели
  const js = await jev.scoresFor(company), src = js ? 'jev' : 'local', thr = js ? .5 : threshold;
  if (js) for (const i of items) { const v = js.get(i.r.code); i.p = typeof v === 'number' ? v : i.p; }
  const viewerRole = opts.viewerRole || company.member_role || 'owner', viewerId = opts.viewerId ? Number(opts.viewerId) : null;
  const on = items.filter(i => i.rule && !i.r.negative).map(({ r, p }) => {
    const saved = st.get(r.code), done = r.steps.map((_, j) => !!(saved?.steps?.[j]));
    const d = r.doc ? docs.get(r.doc) : null, saved2 = !!saved?.steps;
    const allDone = saved2 && done.length > 0 && done.every(Boolean);
    const role = saved?.assignee_role || assigneeRole(r), uid = saved?.assignee_user_id ? Number(saved.assignee_user_id) : null;
    const mine = viewerRole === 'owner' || (uid ? uid === viewerId : role === viewerRole);
    const date = nextDue(r, d);
    return { code: r.code, g: r.g, t: r.t, s: r.s, law: r.law, d: r.d, agency: r.agency, why: r.why, sev: r.sev, p: p ?? 1, lowConf: p != null && p < thr,
      steps: r.steps, done, fine: r.fine || '', fineMax: r.fineMax || 0, art: r.art || '',
      cost: r.cost ? (r.per === 'emp' ? r.cost * Math.max(1, company.employees) : r.cost) : 0, costn: r.costn || '',
      doc: r.doc, docShort: d?.short || '', url: d?.source_url || '', docNote: d?.edition_note || '', inBase: !!d,
      due: r.due || null, dueNote: r.dueNote || '',
      assigneeRole: role, assigneeUserId: uid, assignSrc: saved?.assign_src || 'auto', mine,
      per: r.per || 'ongoing', nextDue: date, overdue: !!date && date < localDate() && !allDone,
      status: allDone ? 'done' : r.sev === 'risk' ? 'risk' : 'open', doneAll: allDone };
  }).sort((a, b) => a.g - b.g || (a.sev === 'risk' ? 0 : 1) - (b.sev === 'risk' ? 0 : 1) || b.p - a.p);
  const off = items.filter(i => !i.rule).map(({ r, p }) => ({ g: r.g, t: r.t, p: p ?? 0, negative: !!r.negative }));
  return { profile, on, off, threshold: thr, docs, src, viewerRole, viewerId };
}

// Срок ближайшего события по требованию: дата акта или ежегодная дата из каталога.
export function nextDue(r, d, today = localDate()) {
  if (r.due?.startsWith('yearly:')) return nextYearly(r.due.slice(7));
  if (d?.valid_until && d.valid_until >= today) return d.valid_until;
  return null;
}

const quarterOf = md => Math.floor((+md.slice(5, 7) - 1) / 3);

// Попадает ли требование в выбранный период. «Год» — срок в этом году, просрочка и невыполненные
// повторяющиеся обязанности; «квартал»/«месяц» — аналогично с более узким окном.
export function inPeriod(r, period, today = localDate()) {
  if (!period || period === 'all') return true;
  const date = r.nextDue, y = today.slice(0, 4), m = today.slice(0, 7);
  if (period === 'year') return (date ? date.startsWith(y) : false) || r.overdue || (!r.doneAll && r.per !== 'ongoing');
  if (period === 'quarter') return (date ? date.startsWith(y) && quarterOf(date) === quarterOf(today) : false) || r.overdue || (!r.doneAll && (r.per === 'quarterly' || r.per === 'monthly'));
  if (period === 'month') return (date ? date.slice(0, 7) === m : false) || r.overdue || (!r.doneAll && r.per === 'monthly');
  return true;
}

export function applyFilters(items, o = {}) {
  const scope = o.scope || 'all', role = o.role || '', status = o.status || 'all', period = o.period || 'all';
  const group = o.group === undefined || o.group === '' || o.group === null ? null : +o.group, q = String(o.q || '').trim().toLowerCase();
  const today = localDate();
  return items.filter(x => {
    if (scope === 'mine' && !x.mine) return false;
    if (scope === 'team' && !team.canManage(o.viewerRole) && o.viewerRole !== 'owner') return false;
    if (role && x.assigneeRole !== role) return false;
    if (group !== null && x.g !== group) return false;
    if (status === 'open' && x.doneAll) return false;
    if (status === 'done' && !x.doneAll) return false;
    if (status === 'risk' && x.status !== 'risk') return false;
    if (!inPeriod(x, period, today)) return false;
    if (q && !(`${x.s} ${x.t} ${x.law}`.toLowerCase().includes(q))) return false;
    return true;
  });
}

// Кто отвечает за требование: ручное назначение важнее очереди по умолчанию.
export const applyAssignee = (code, role) => role || assigneeRole(byCode.get(code));

export function counts(items, viewerRole = 'owner') {  const today = localDate();
  return {
    all: items.length,
    mine: items.filter(x => x.mine).length,
    risk: items.filter(x => x.status === 'risk').length,
    done: items.filter(x => x.doneAll).length,
    overdue: items.filter(x => x.overdue).length,
    year: items.filter(x => inPeriod(x, 'year', today)).length,
    quarter: items.filter(x => inPeriod(x, 'quarter', today)).length,
  };
}

// Сводка по участникам: сколько требований, сколько с риском, ближайший срок.
export async function teamOverview(company, items) {
  const list = await team.members(company.id);
  return list.map(m => {
    const own = items.filter(x => x.assigneeUserId ? x.assigneeUserId === Number(m.user_id) : x.assigneeRole === m.role);
    const open = own.filter(x => !x.doneAll);
    return { userId: m.user_id, name: m.name || m.email, email: m.email, role: m.role, total: own.length,
      risk: own.filter(x => x.status === 'risk').length, done: own.filter(x => x.doneAll).length, open: open.length,
      nextDue: open.map(x => x.nextDue).filter(Boolean).sort()[0] || null };
  });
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

export async function dashboard(user, company, opts = {}) {
  jev.ensureScores(company);
  const memberRole = company.member_role || 'owner';
  const { on, off, threshold, docs, src } = await companyReqs(company, { viewerId: user.id, viewerRole: memberRole });
  const m = model(), st = await stats();
  // специалист видит только свои требования, собственник и управляющий — все
  const visible = team.canManage(memberRole) ? on : on.filter(x => x.mine);
  const view = applyFilters(visible, { ...opts, viewerRole: memberRole });
  const groups = GROUPS.map(g => ({ ...g, na: off.filter(o => o.g === g.id).sort((a, b) => a.negative - b.negative || b.p - a.p).slice(0, 5).map(o => o.t) }));
  // старые уведомления о редакциях, созданные по грубой оценке классификатора (без привязки к требованию), не показываем
  const notifications = (await sb.select(`notifications?select=id,kind,title,body,todo,req_code,url,created_at,read_at&company_id=eq.${Number(company.id)}&order=id.desc&limit=40`))
    .filter(n => n.kind !== 'law' || n.req_code).slice(0, 20);
  // «мониторинг изменений» показывает последнюю новую редакцию только по актам, которые относятся
  // к применимым требованиям этой компании: иначе в карточке мелькал чужой закон (например, 102-ФЗ)
  const mineDocs = new Set(on.map(r => r.doc).filter(Boolean));
  let lc = null;
  if (mineDocs.size) {
    const rows = await sb.select('doc_changes?select=detected_at,added,removed,documents(code,short)&order=id.desc&limit=200');
    lc = rows.find(c => c.documents?.code && mineDocs.has(c.documents.code)) || null;
  }
  const lastChange = lc ? { detected_at: lc.detected_at, short: lc.documents?.short, added: lc.added, removed: lc.removed } : undefined;
  const bank = await sb.one(`bank_apps?select=number,total,created_at&company_id=eq.${Number(company.id)}&order=id.desc&limit=1`);
  const checkedAt = await kv.get('monitor.lastRun');
  return {
    user: { id: user.id, email: user.email, name: user.name, role: user.role, memberRole },
    company: { ...company, flags: company.flags || {}, industryName: INDUSTRIES.find(i => i.id === company.industry)?.name || '' },
    groups, reqs: visible, view, counts: counts(visible),
    filters: { scope: opts.scope || 'all', period: opts.period || 'all', status: opts.status || 'all', role: opts.role || '', group: opts.group ?? null },
    team: team.canManage(memberRole) ? await teamOverview(company, on) : [],
    greys: off.map(o => +o.p.toFixed(3)),
    onboarding: onboarding.view(await onboarding.load(company, memberRole, user.id), memberRole, company),
    stats: { docs: st.docs, chunks: st.chunks, catalog: on.length + off.length, threshold, classifier: src, jev: jev.enabled() ? cfg.jev.model : null, disagree: on.filter(r => r.lowConf).length, model: m?.info || null, checkedAt, lastChange,
      llm: giga.enabled() ? cfg.gigachat.model : null, smtp: !!cfg.smtp },
    deadlines: deadlines(on, docs).slice(0, 5),
    notifications, ntf: await ntfSettings(company.id, user.email), bank,
    meta: { industries: INDUSTRIES, flags: FLAGS, roles: ROLES, periods: PERIODS },
  };
}

export async function setStep(company, code, j, v) {
  const r = byCode.get(code); if (!r || r.negative || j < 0 || j >= r.steps.length) throw Object.assign(new Error('Нет такого шага'), { status: 400 });
  const cur = await sb.one(`req_state?select=steps&company_id=eq.${Number(company.id)}&code=eq.${encodeURIComponent(code)}`);
  const steps = r.steps.map((_, i) => !!(cur?.steps ? cur.steps[i] : false)); steps[j] = !!v;
  await sb.insert('req_state', { company_id: Number(company.id), code, steps, updated_at: new Date().toISOString() },
    { prefer: 'resolution=merge-duplicates,return=minimal' });
  return steps;
}
