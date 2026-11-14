// npm run eval — качество поиска: попадает ли нужный акт (и статья) в выдачу по контрольным вопросам.
// Без параметров — поиск как есть (без плана). --plan — с планом без модели (акты и статьи, названные в вопросе).
// --llm — с планом GigaChat (нужен ключ). --cand N — заодно проверить отбор актов-кандидатов для плана на большой базе:
// попадает ли нужный акт в N ближайших к вопросу (на малой базе модель видит все акты, и отбор не включается). --extra / --all — дополнительные вопросы, не участвовавшие в подборе порогов.
import { search, stats, candidateDocs, expand } from '../server/search.js';
import { embedOne } from '../server/embed.js';
import { plan, regexPlan } from '../server/planner.js';
import { CASES, EXTRA, cafeReqs } from './eval-cases.js';

const has = n => process.argv.includes(n), mode = has('--llm') ? 'llm' : has('--plan') ? 'plan' : 'none';
const cases = has('--all') ? [...CASES, ...EXTRA] : has('--extra') ? EXTRA : CASES, { reqs } = cafeReqs();
const s = stats(); console.log(`База: ${s.docs} актов, ${s.chunks} фрагментов · план поиска: ${{ none: 'нет', plan: 'без модели', llm: 'GigaChat' }[mode]}\n`);
let doc3 = 0, doc6 = 0, art6 = 0, artN = 0, skipped = 0, viaLlm = 0, candOk = 0; const candN = has('--cand') ? +process.argv[process.argv.indexOf('--cand') + 1] || 10 : 0, candMiss = [];
for (const [question, doc, art] of cases) {
  const qEmb = await embedOne(expand(question), 'query');
  if (candN) { const c = candidateDocs(question, qEmb, candN, true); if (c.includes(doc)) candOk++; else candMiss.push(`${question} → ${doc}`); }
  const pl = mode === 'llm' ? await plan(question, reqs, { candidates: candidateDocs(question, qEmb) }) : mode === 'plan' ? regexPlan(question) : null; viaLlm += pl?.source === 'llm';
  const hits = await search(question, { k: pl?.k || 6, plan: pl, qEmb });
  if (!hits.length) { skipped++; continue; }
  const d3 = hits.slice(0, 3).some(h => h.doc.code === doc), d6 = hits.some(h => h.doc.code === doc), a6 = art ? hits.some(h => h.doc.code === doc && art.split('|').some(x => h.ref === 'ст. ' + x)) : null;
  doc3 += d3; doc6 += d6; if (art) { artN++; art6 += a6; }
  console.log(`${d6 ? (a6 === false ? '~' : '✓') : '✗'} ${question}\n    ожидалось: ${doc}${art ? ' ст. ' + art : ''} | найдено: ${hits.slice(0, 4).map(h => h.doc.code + (h.ref ? ' ' + h.ref : '')).join(' · ')}`
    + (pl ? `\n    план: ${pl.docs.join(', ') || '—'}${pl.arts.length ? ' · ' + pl.arts.map(a => a.doc + ' ' + a.ref).join(', ') : ''}${pl.queries.length ? ' · «' + pl.queries.join('» «') + '»' : ''}` : ''));
}
const n = cases.length - skipped;
console.log(`\nНужный акт в топ-3: ${doc3}/${n} (${Math.round(doc3 / n * 100)}%) · в выдаче: ${doc6}/${n} (${Math.round(doc6 / n * 100)}%) · нужная статья в выдаче: ${art6}/${artN} (${Math.round(art6 / Math.max(1, artN) * 100)}%)${mode === 'llm' ? ` · план от модели: ${viaLlm}/${cases.length}` : ''}`);
if (candN) console.log(`Нужный акт среди ${candN} актов-кандидатов из ${s.docs}: ${candOk}/${cases.length}${candMiss.length ? '\n  нет: ' + candMiss.join('\n  нет: ') : ''}`);
process.exit(0);
