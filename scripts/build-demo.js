// Сборка демо-стенда для GitHub Pages: страница + снимок данных + клиентский шим API.
// Реального сервера на Pages нет, поэтому данные считаются из каталога на этапе сборки,
// а действия пользователя сохраняются в localStorage (см. demo/demo-api.js).
import fs from 'node:fs';
import path from 'node:path';
import { CATALOG, GROUPS, INDUSTRIES, ROLES, PERIODS, derive, assigneeRole } from '../server/catalog.js';
import { SOURCES } from '../server/sources.js';
import { ROOT } from '../server/config.js';

const DEMO = path.join(ROOT, 'demo');
const today = new Date().toISOString().slice(0, 10);

const company = {
  id: 1, user_id: 1, name: 'ООО «Медок»', inn: '7724012345', okved: '56.10', industry: 'catering',
  role: 'Владелец', employees: 12, area: 84, premises: 'rent', member_role: 'owner',
  flags: { cash: true, pdn: true, online: true, signage: true, alcohol: true, food: true },
};
const prof = derive(company);
const docs = new Map(SOURCES.map(s => [s.code, s]));
const nextYearly = md => { const y = +today.slice(0, 4); return `${y}-${md}` >= today ? `${y}-${md}` : `${y + 1}-${md}`; };
const nextDue = r => r.due?.startsWith('yearly:') ? nextYearly(r.due.slice(7)) : null;

let n = 0;
const on = CATALOG.filter(r => r.rule(prof) && !r.negative).map(r => {
  const p = +(0.84 + ((n++ * 7) % 14) / 100).toFixed(2); // правдоподобный разброс уверенности
  const d = r.doc ? docs.get(r.doc) : null, date = nextDue(r);
  return {
    code: r.code, g: r.g, t: r.t, s: r.s, law: r.law, d: r.d, agency: r.agency, why: r.why, sev: r.sev,
    p, lowConf: false, steps: r.steps, done: r.steps.map(() => false), fine: r.fine || '', fineMax: r.fineMax || 0, art: r.art || '',
    cost: r.cost ? (r.per === 'emp' ? r.cost * Math.max(1, company.employees) : r.cost) : 0, costn: r.costn || '',
    doc: r.doc || null, docShort: d?.short || '', url: '', docNote: '', inBase: !!d,
    due: r.due || null, dueNote: r.dueNote || '', assigneeRole: assigneeRole(r), assigneeUserId: null, assignSrc: 'auto', mine: true,
    per: r.per || 'ongoing', nextDue: date, overdue: !!date && date < today, status: r.sev === 'risk' ? 'risk' : 'open', doneAll: false,
  };
}).sort((a, b) => a.g - b.g || (a.sev === 'risk' ? 0 : 1) - (b.sev === 'risk' ? 0 : 1) || b.p - a.p);

const off = CATALOG.filter(r => !r.rule(prof)).map(r => ({ g: r.g, t: r.t, p: 0.12, negative: !!r.negative }));
// на макете и в списке — только ведомства, применимые к отрасли: иначе индекс групп
// в интерфейсе разойдётся с массивом домов и макет не построится
const usedGroups = new Set(on.map(r => r.g));
const visibleGroups = GROUPS.filter(g => !g.only || g.only.includes(company.industry) || usedGroups.has(g.id));
const groups = visibleGroups.map(g => ({
  ...g,
  na: off.filter(o => o.g === g.id).sort((a, b) => b.p - a.p).slice(0, 5).map(o => o.t),
}));
const deadlines = on.filter(r => r.nextDue).sort((a, b) => a.nextDue.localeCompare(b.nextDue)).slice(0, 3)
  .map(r => ({ date: r.nextDue, title: r.s, note: r.dueNote, code: r.code, key: 'due:' + r.code + ':' + r.nextDue }));

const BOOT = {
  user: { id: 1, email: 'demo@bazis.local', name: 'Яна', role: 'user', memberRole: 'owner' },
  company: { ...company, industryName: INDUSTRIES.find(i => i.id === company.industry)?.name || '' },
  groups, reqs: on,
  counts: { all: on.length, risk: on.filter(r => r.status === 'risk').length, done: 0, overdue: on.filter(r => r.overdue).length },
  stats: {
    docs: 134, chunks: 41790, catalog: on.length + off.length, threshold: 0.8, classifier: 'local', jev: null, disagree: 0,
    model: null, checkedAt: null, lastChange: null, llm: 'GigaChat', smtp: false,
  },
  deadlines, notifications: [],
  ntf: { on: false, kinds: { law: true, due: true, newreq: true, bank: false }, ch: { app: true, email: false }, email: '', freq: 'now' },
  onboarding: { percent: 100, tour: { done: true, step: 0 } },
  greys: off.map(o => o.p),
  meta: { industries: INDUSTRIES, roles: ROLES, periods: PERIODS },
};

let html = fs.readFileSync(path.join(ROOT, 'web', 'app.html'), 'utf8');
const before = html.length;
// шим API и снимок данных должны выполниться до основного скрипта
html = html.replace('<script>', '<script src="boot.js"></script>\n<script src="demo-api.js"></script>\n<script>');
// выход из демо не должен вести на несуществующий /login
html = html.replace("await api('/api/auth/logout', {body:{}}); } catch (_) {} location.href = '/login';", "await api('/api/auth/logout', {body:{}}); } catch (_) {} location.reload();");
// заметная, но не мешающая пометка о режиме демо
html = html.replace('</body>', `<div id="demoBadge" style="position:fixed;right:1rem;bottom:3.4rem;z-index:60;background:#fff;border:1px solid #dfe4e4;border-left:.2rem solid #cc2222;padding:.35rem .6rem;font:600 .58rem/1.3 'JetBrains Mono',monospace;letter-spacing:.08em;color:#5F6A6C;box-shadow:0 .3rem 1rem rgba(30,45,45,.12);pointer-events:none">ДЕМО-СТЕНД · ДАННЫЕ ХРАНЯТСЯ В БРАУЗЕРЕ</div></body>`);

if (html.length === before) { console.error('Не удалось внедрить демо-скрипты: изменилась разметка app.html'); process.exit(1); }
fs.mkdirSync(DEMO, { recursive: true });
fs.writeFileSync(path.join(DEMO, 'boot.js'), 'window.__DEMO_BOOT = ' + JSON.stringify(BOOT) + ';\n');
fs.writeFileSync(path.join(DEMO, 'index.html'), html);
fs.writeFileSync(path.join(DEMO, '.nojekyll'), '');
console.log(`демо собрано: ${on.length} требований, ${groups.length} ведомств, ${deadlines.length} срока`);
