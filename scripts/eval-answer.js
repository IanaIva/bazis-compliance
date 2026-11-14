// Сквозная проверка ответов чата (нужен ключ GigaChat): попала ли нужная норма в ссылки ответа, сколько ссылок лишних,
// сколько вопросов осталось без ответа модели и сколько это заняло времени.
// Запуск: node scripts/eval-answer.js [--extra | --all] [--limit N] [--json файл]
import fs from 'node:fs';
import { q } from '../server/db.js';
import { ask } from '../server/rag.js';
import * as giga from '../server/gigachat.js';
import { CASES, EXTRA, CAFE, cafeReqs } from './eval-cases.js';

const arg = n => { const i = process.argv.indexOf(n); return i < 0 ? null : process.argv[i + 1] ?? ''; };
const has = n => process.argv.includes(n);
let cases = has('--all') ? [...CASES, ...EXTRA] : has('--extra') ? EXTRA : CASES;
if (arg('--limit')) cases = cases.slice(0, +arg('--limit'));
if (!giga.enabled()) console.log('GigaChat не настроен — проверяется режим цитат.\n');

const codeByShort = new Map(q.all('SELECT code, short FROM documents').map(d => [d.short, d.code]));
const { profile, reqs } = cafeReqs(), rows = [];
let docOk = 0, artOk = 0, artN = 0, llm = 0, cites = 0, ms = 0, errors = 0;
for (const [question, doc, art] of cases) {
  let r; try { r = await ask(CAFE, profile, reqs, question); } catch (e) { errors++; console.log(`! ${question}\n    ОШИБКА ${e.message}`); continue; }
  const cs = r.citations.map(c => ({ doc: codeByShort.get(c.doc) || c.doc, ref: c.ref }));
  const d = cs.some(c => c.doc === doc), a = art ? cs.some(c => c.doc === doc && art.split('|').some(x => c.ref === 'ст. ' + x)) : null;
  docOk += d; if (art) { artN++; artOk += a; } llm += r.mode === 'gigachat'; cites += cs.length; ms += r.ms; errors += !!r.llmError;
  rows.push({ question, doc, art, ok: d, artOk: a, mode: r.mode, ms: r.ms, citations: cs, answer: r.answer, route: r.route, llmError: r.llmError });
  console.log(`${d ? (a === false ? '~' : '✓') : '✗'} ${question}\n    ожидалось: ${doc}${art ? ' ст. ' + art : ''} | ссылки: ${cs.map(c => c.doc + (c.ref ? ' ' + c.ref : '')).join(' · ') || '—'} | ${r.mode}, ${r.ms} мс${r.stages ? ` (план ${r.stages.plan}, поиск ${r.stages.search}, ответ ${r.stages.answer})` : ''}${r.llmError ? ' | ' + r.llmError : ''}`);
  if (has('--verbose')) console.log('    ' + r.answer.replace(/\n/g, '\n    '));
}
const n = rows.length || 1;
console.log(`\nНужный акт в ссылках ответа: ${docOk}/${n} (${Math.round(docOk / n * 100)}%) · нужная статья: ${artOk}/${artN} · ответ модели: ${llm}/${n} · ссылок на ответ: ${(cites / n).toFixed(1)} · ${Math.round(ms / n)} мс на вопрос · ошибок: ${errors}`);
if (arg('--json')) fs.writeFileSync(arg('--json'), JSON.stringify(rows, null, 1));
process.exit(0);
