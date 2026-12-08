// Планировщик поиска: до обращения к базе решает, ГДЕ искать ответ. Подход перенесён из azamat1ch/difc-legal-rag
// (planner-first retrieval): один короткий JSON-ответ модели задаёт акты, в которых лежит норма, уточняющие запросы
// языком актов и признак вопроса об ответственности. Тем же запросом определяется пункт чек-листа — отдельный
// вызов судьи (judge.routeQuestion) для чата больше не нужен, число обращений к GigaChat на вопрос не выросло.
// Прямые упоминания («ст. 136 ТК», «152-ФЗ», «ППР 1479») разбираются без модели — это же запасной путь при сбое.
import * as judge from './judge.js';
import { allDocs, refDocs } from './search.js';

export const enabled = () => judge.enabled();
export const MAX_LIST = 40;
const FINE_Q = /штраф|ответственност|наказан|санкци|грозит|оштраф|что будет (?:за|если)|чем (?:это )?чревато|чем (?:я |мы )?риску/i;
const esc = s => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
const B = '(?<![а-яёa-z\\d])', E = '(?![а-яёa-z\\d])';
const NAMED = {
  koap: `${B}коап${E}|кодекс[а-яё]* (?:рф |российской федерации )?об административных`,
  tk: `${B}тк${E}|трудов[а-яё]+ кодекс`,
  zpp: `защит[а-яё]+ прав потребител|${B}зо?зпп${E}`,
};

// по каким написаниям акт узнаётся в вопросе: «152-ФЗ», «ФЗ № 152», «постановление 1479», «902-ПП», «СанПиН … 4282»
function aliasRe(d) {
  const p = [], s = d.short;
  if (NAMED[d.code]) p.push(NAMED[d.code]);
  let m = /(\d+)-ФЗ/.exec(s); if (m) p.push(`(?<!\\d)${m[1]}\\s*-?\\s*фз${E}`, `${B}фз\\s*(?:№|n)?\\s*-?\\s*${m[1]}(?!\\d)`);
  m = /№\s*(\d+)(н|-ПП)?/.exec(s); if (m) p.push(`(?:№|${B}ппр|${B}пп|постановлен[а-яё]*|приказ[а-яё]*|правил[а-яё]*)[^.?!\\d]{0,30}${m[1]}(?!\\d)`, `(?<!\\d)${m[1]}\\s*-\\s*пп${E}`);
  m = /(СанПиН|СП)\s*([\d./]+)-\d+/.exec(s); if (m) p.push(`(?:санпин|${B}сп)\\s*[\\d./]*${esc(m[2].split('.').pop())}(?!\\d)`);
  return p.length ? new RegExp(p.join('|'), 'i') : null;
}
const memo = new WeakMap();
async function index() {
  const docs = await allDocs(); let ix = memo.get(docs);
  if (!ix) memo.set(docs, ix = docs.map(d => ({ d, re: aliasRe(d) })));
  return ix;
}

const ART = /(?<![а-яё])(?:ст\.|стать[а-яё]+)\s*(\d+(?:\.\d+)*(?:-\d+)?)/gi, PT = /(?<![а-яё])(?:п\.|пункт[а-яё]*)\s*(\d+(?:\.\d+)*)/gi;
const K_BY_ROUTE = { general: 6, law: 6, fine: 8, multi: 8 };
const routeOf = p => p.fine ? 'fine' : p.docs.length > 1 ? 'multi' : p.docs.length ? 'law' : 'general';
const finish = p => { p.route = routeOf(p); p.k = K_BY_ROUTE[p.route]; return p; };

// Разбор без модели: названные в вопросе акты и статьи. Статья без названного акта привязывается к акту,
// только если такой номер есть не более чем в двух актах базы (иначе это догадка).
export async function regexPlan(question) {
  const ql = question.toLowerCase().replace(/ё/g, 'е'), docs = (await index()).filter(x => x.re?.test(ql)).map(x => x.d.code), fine = FINE_Q.test(question);
  const refs = [...question.matchAll(ART)].map(m => 'ст. ' + m[1].replace(/\.$/, '')).concat([...question.matchAll(PT)].map(m => 'п. ' + m[1].replace(/\.$/, '')));
  const arts = [];
  for (const ref of new Set(refs)) {
    const all = await refDocs(ref);
    let where = docs.filter(c => all.includes(c));
    if (!where.length && !docs.length) { if (all.length && all.length <= 2) where = all; }
    for (const doc of where) arts.push({ doc, ref });
  }
  for (const a of arts) if (!docs.includes(a.doc)) docs.push(a.doc);
  if (fine && !docs.includes('koap') && (await allDocs()).some(d => d.code === 'koap')) docs.push('koap');
  return finish({ source: 'regex', docs: docs.slice(0, 3), arts, queries: [], fine, code: null, onTopic: null });
}

const docLine = d => d.short + (/[«(]/.test(d.short) ? '' : (t => t ? ` — ${t[1].slice(0, 90)}` : '')(/"([^"]{12,})"/.exec(d.title)));

// reqs — требования чек-листа компании. Никогда не бросает исключение: при сбое модели возвращает разбор без неё.
export async function plan(question, reqs = [], opts) {
  const base = await regexPlan(question);
  if (!opts?.chat && !enabled()) return base;
  // модели показывается не больше MAX_LIST актов: вся база, пока она мала, иначе — названные в вопросе акты,
  // кандидаты по близости к вопросу (opts.candidates, см. candidateDocs в search.js) и КоАП для вопросов об ответственности
  const live = (await allDocs()).filter(d => !d.edition_note), byCode = new Map(live.map(d => [d.code, d]));
  const docs = live.length <= MAX_LIST ? live : [...new Set([...base.docs, ...(opts?.candidates || []).slice(0, MAX_LIST - 4), 'koap'])].map(c => byCode.get(c)).filter(Boolean).slice(0, MAX_LIST);
  const list = reqs.map((r, i) => `${i + 1}. ${r.s}: ${r.t}`).join('\n') || '(пусто)';
  try {
    const a = await judge.askJson(`Вопрос владельца бизнеса: «${question.slice(0, 500)}»\n\nТребования из чек-листа компании:\n${list}\n\n`
      + `Нормативные акты в базе (обозначены буквой A и номером):\n${docs.map((d, i) => `A${i + 1}. ${docLine(d)}`).join('\n')}\n\n`
      + 'Составь план поиска ответа в базе. Поля:\n'
      + '1) n — номер одного требования из чек-листа, о котором этот вопрос (включая вопросы о штрафе, сроках и документах по нему); 0 — если вопрос не про требования из списка;\n'
      + '2) on_topic — true, если вопрос об обязанностях бизнеса, требованиях закона, проверках, штрафах или документах компании; false — если вопрос бытовой или посторонний;\n'
      + '3) fine — true, если спрашивают об ответственности: штраф, наказание, «что будет, если не сделать»;\n'
      + '4) docs — обозначения актов из базы (не больше трёх), в тексте которых нужно искать ответ, самый важный первым. Если fine = true, укажи и КоАП, и акт, где записана сама обязанность. Если подходящего акта нет — [];\n'
      + '5) queries — один или два коротких (3–7 слов) поисковых запроса из ключевых слов ТЕМ ЯЗЫКОМ, КОТОРЫМ НАПИСАНЫ АКТЫ (не разговорным): первый — суть вопроса, второй — другие термины для той же нормы. Если в вопросе две разные темы — по запросу на каждую, не больше трёх.\n'
      + 'Формат ответа: {"n": 0, "on_topic": true, "fine": false, "docs": ["A1"], "queries": ["...", "..."]}', { maxTokens: 160, ...opts });
    if (!a || typeof a !== 'object' || Array.isArray(a)) return base;
    const n = +a.n, r = Number.isInteger(n) && n >= 1 && n <= reqs.length ? reqs[n - 1] : null;
    const picked = (Array.isArray(a.docs) ? a.docs : []).map(x => docs[+String(x).replace(/\D/g, '') - 1]?.code).filter(Boolean);
    // названное в вопросе прямо важнее догадки модели
    const merged = [...new Set([...base.docs.filter(c => c !== 'koap' || base.arts.some(x => x.doc === 'koap') || !picked.length), ...picked, ...base.docs])].slice(0, 3);
    return finish({ source: 'llm', docs: merged, arts: base.arts, fine: base.fine || a.fine === true,
      queries: (Array.isArray(a.queries) ? a.queries : []).filter(x => typeof x === 'string' && x.trim().length > 3).map(x => x.trim().slice(0, 200)).slice(0, 3),
      code: r ? r.code : null, onTopic: typeof a.on_topic === 'boolean' ? a.on_topic : null });
  } catch (e) { console.error('[planner]', e.message); return base; }
}
