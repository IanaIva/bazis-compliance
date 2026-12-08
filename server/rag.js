// RAG: вопрос → поиск фрагментов НПА → ответ GigaChat строго по фрагментам со ссылками [n].
// Если LLM недоступна — режим цитат: наиболее релевантные предложения из найденных норм.
import { search, candidateDocs, expand, sourceChunks, lawRefs, chunksByRef, hitsByIds } from './search.js';
import { CATALOG } from './catalog.js';
import { embedOne, dot } from './embed.js';
import * as giga from './gigachat.js';
import * as jev from './jev.js';
import * as planner from './planner.js';
import { model } from './classifier.js';
import { INDUSTRIES } from './catalog.js';
import { tokenize } from './text.js';

const SYSTEM = `Ты — помощник по обязательным требованиям для малого бизнеса Москвы. Отвечай ТОЛЬКО на основе пронумерованных фрагментов нормативных актов из сообщения пользователя.
Правила:
1. После каждого утверждения ставь ссылку на фрагмент в квадратных скобках, например [1] или [2][3].
2. Не используй знания вне фрагментов. Суммы штрафов, сроки и номера статей называй только если они есть во фрагментах.
3. Если фрагменты не содержат ответа — напиши: «В базе НПА не нашлось нормы, которая прямо отвечает на вопрос» и коротко укажи, что близкого нашлось.
4. Пиши по-русски, простым языком, без вступлений: 2–5 предложений. Если уместно, закончи одной фразой «Что сделать: …».
5. Учитывай профиль компании: если норма к такому бизнесу не относится — скажи об этом.
6. Если санкция различается для граждан, должностных лиц, индивидуальных предпринимателей и юридических лиц — называй размер именно для организационной формы компании из профиля и по основной части статьи (обычный случай), а не по частям про особые режимы или повторные нарушения.
7. Исключения и оговорки передавай близко к тексту нормы, не обобщай их своими словами.`;

// Ответ по схеме (schema-guided reasoning, как в azamat1ch/difc-legal-rag): порядок полей заставляет модель сначала
// оценить каждый фрагмент, затем решить, есть ли ответ, и только потом писать текст; ссылки берутся из её же отбора.
const SGR = `

Ответ верни одним JSON-объектом без markdown, поля строго в этом порядке:
{"evidence": "только полезные фрагменты: номер и в 5–10 словах, что в нём есть по вопросу (например: 2 — срок уведомления; 4 — размер штрафа для юрлиц)",
 "answerable": true,
 "cite": [1],
 "answer": "текст ответа по правилам выше, со ссылками [n]"}
- answerable = false только если ни один фрагмент не отвечает на вопрос даже частично; тогда cite = [], а answer — фраза из правила 3.
- cite — номера фрагментов, на которых держится ответ: только те, без которых утверждения ответа нельзя проверить.
- Внутри строк не используй двойные кавычки и переносы строк.`;

// Разбор ответа по схеме. Возвращает { answer, cite, answerable } либо null, если это не JSON (тогда текст берётся как есть).
export function parseSgr(text, n) {
  const m = text.replace(/```(?:json)?/g, '').match(/\{[\s\S]*\}/); let o = null;
  if (m) { try { o = JSON.parse(m[0]); } catch { try { o = JSON.parse(m[0].replace(/[\r\n\t]+/g, ' ')); } catch { /* ниже — разбор по полям */ } } }
  if (!o) { // модель оборвала или испортила JSON — достаём текст ответа и номера
    const a = /"answer"\s*:\s*"([\s\S]*?)"\s*}?\s*$/.exec(text.trim()) || /"answer"\s*:\s*"([\s\S]*)/.exec(text); if (!a) return null;
    o = { answer: a[1].replace(/\\n/g, ' ').replace(/\\"/g, '"').replace(/"\s*}?\s*$/, ''), cite: (/"cite"\s*:\s*\[([\d\s,]*)\]/.exec(text)?.[1] || '').split(',').map(Number), answerable: !/"answerable"\s*:\s*false/.test(text) };
  }
  if (typeof o.answer !== 'string' || !o.answer.trim()) return null;
  const ok = x => Number.isInteger(x) && x >= 1 && x <= n;
  return { answer: o.answer.trim(), cite: [...new Set((Array.isArray(o.cite) ? o.cite : []).map(Number).filter(ok))], answerable: o.answerable !== false };
}

const FINE_Q = /штраф|ответственност|наказан|санкци|грозит|оштраф/i;
const MIN_COS = +(process.env.RAG_MIN_COS || .82); // подобрано на контрольных вопросах: по теме ≥ 0.82, не по теме < 0.82
const NEAR_MIN = .86;
const OFF_TOPIC = 'В базе НПА не нашлось норм по этому вопросу. Сервис отвечает на вопросы об обязательных требованиях к бизнесу: пожарная безопасность, санитарные правила, персональные данные, труд, касса, вывеска и другие. Попробуйте переформулировать.';
const reqToks = new Map();
// ближайшие требования каталога: смысловая близость + совпадение ключевых слов с названием требования
export function nearestReqs(qx, qEmb, mdl) {
  const qt = new Set(tokenize(qx));
  return CATALOG.filter(r => !r.negative).map(r => {
    const e = mdl.embByCode.get(r.code); if (!e) return { r, s: 0 };
    let tk = reqToks.get(r.code); if (!tk) reqToks.set(r.code, tk = new Set(tokenize(r.s + ' ' + r.t)));
    let shared = 0; for (const w of qt) if (tk.has(w)) shared++;
    return { r, s: dot(qEmb, e) + Math.min(3, shared) * .02 };
  }).sort((x, y) => y.s - x.s);
}

// во внешнюю модель уходит только организационная форма, без названия компании
const legalForm = c => /^\s*(ИП|индивидуальн)/i.test(c.name || '') ? 'индивидуальный предприниматель' : 'юридическое лицо';
const profileLine = (c, p) => `организационная форма: ${legalForm(c)}; ${INDUSTRIES.find(i => i.id === c.industry)?.name || c.industry}${c.okved ? ', ОКВЭД ' + c.okved : ''}; работников: ${c.employees}; помещение: ${c.premises === 'none' ? 'нет' : c.area + ' м² (' + (c.premises === 'own' ? 'собственность' : 'аренда') + ')'}; ${[p.alcohol && 'продаёт алкоголь', p.online && 'есть сайт/онлайн-заказы', p.pdn && 'собирает данные клиентов', p.cash && 'принимает оплату от физлиц'].filter(Boolean).join(', ') || 'без особенностей'}`;
const cite = h => ({ id: h.id, label: `${h.doc.short}${h.ref ? ' · ' + h.ref : ''}`, doc: h.doc.short, ref: h.ref, heading: h.heading, text: h.text, url: h.doc.source_url, note: h.doc.edition_note });

function extractive(question, hits) {
  const qt = new Set(tokenize(question)), picked = [], fine = FINE_Q.test(question);
  hits.slice(0, 3).forEach((h, i) => {
    // в статьях КоАП диспозиция и санкция — одна длинная фраза, делим только по абзацам и точкам
    const sents = h.text.split(/(?<=\.)\s+(?=[А-Я0-9])|\n/).filter(s => s.length > 40 && !/^Статья\s+[\d.]+/.test(s));
    const best = sents.map(s => ({ s, sc: tokenize(s).filter(t => qt.has(t)).length / Math.sqrt(8 + s.length / 40) + (fine && /юридических лиц/.test(s) ? 1 : 0) })).sort((a, b) => b.sc - a.sc)[0];
    if (best && (best.sc > 0 || i === 0)) picked.push(`«${best.s.trim().slice(0, 700)}${best.s.trim().length > 700 ? '…' : ''}» [${i + 1}]`);
  });
  return picked.length ? 'Нашлось в базе НПА (дословные цитаты, без пересказа): ' + picked.join(' ') : 'В базе НПА не нашлось подходящих норм. Попробуйте переформулировать вопрос.';
}

// reqs — применимые к компании требования (для привязки ответа к пункту чек-листа и персонализации поиска)
export async function ask(company, profile, reqs, question) {
  const t0 = Date.now(), qx = expand(question);
  // план поиска заодно привязывает вопрос к пункту чек-листа; на большой базе модель выбирает из актов-кандидатов
  const qEmb = await embedOne(qx, 'query'), pl = await planner.plan(question, reqs, { candidates: await candidateDocs(question, qEmb, planner.MAX_LIST) });
  const boostDocs = new Set(reqs.map(r => r.doc).filter(Boolean)), fineQ = FINE_Q.test(question) || pl.fine, stages = { plan: Date.now() - t0 };
  let hits = await search(question, { k: pl.k, boostDocs, qEmb, plan: pl });
  // вопрос не по теме базы: ни один фрагмент не близок по смыслу — не выдаём случайные цитаты
  // (кроме случая, когда в вопросе прямо названа статья, которая есть в базе)
  if (!hits.length || (hits.maxCos < MIN_COS && !pl.arts.length))
    return { answer: OFF_TOPIC, citations: [], mode: 'none', req: null, llmError: null, ms: Date.now() - t0, route: 'ПОИСК ПО БАЗЕ НПА · ПОДХОДЯЩИХ НОРМ НЕТ' };
  // Подсказка от каталога: ближайшие по смыслу требования указывают, в каком акте искать норму, а для вопросов
  // об ответственности — какую статью КоАП показать (её текст общий и по смыслу вопроса находится плохо).
  const mdl = model(), front = [], mid = [], hints = []; let near = mdl ? nearestReqs(qx, qEmb, mdl) : [], router = 'local';
  // Jev (Choice) точнее определяет, к какому требованию чек-листа относится вопрос; при сбое остаётся локальная эвристика
  if (jev.enabled() && reqs.length) {
    try {
      const rt = await jev.routeQuestion(question, reqs), hit = rt.code && rt.p >= .55 && CATALOG.find(r => r.code === rt.code);
      if (hit) { near = [{ r: hit, s: 1 }, ...near.filter(n => n.r.code !== hit.code)]; router = 'jev'; }
      else if (rt.code === null && rt.onTopic !== null && rt.onTopic < .1 && hits.maxCos < MIN_COS + .02) return { answer: OFF_TOPIC, citations: [], mode: 'none', req: null, llmError: null, ms: Date.now() - t0, route: 'JEV: ВОПРОС НЕ О ТРЕБОВАНИЯХ К БИЗНЕСУ' };
    } catch (e) { console.error('[jev]', e.message); }
  }
  // GigaChat-судья: на контрольных вопросах привязывает к пункту чек-листа точнее локальной эвристики (scripts/eval-route.js)
  let noLink = false;
  if (router === 'local' && pl.source === 'llm' && reqs.length) {
    const hit = pl.code && CATALOG.find(r => r.code === pl.code);
    if (hit) { near = [{ r: hit, s: 1 }, ...near.filter(n => n.r.code !== hit.code)]; router = 'giga'; }
    else if (pl.onTopic === false && hits.maxCos < MIN_COS + .02 && !pl.arts.length) return { answer: OFF_TOPIC, citations: [], mode: 'none', req: null, llmError: null, ms: Date.now() - t0, route: 'GIGACHAT: ВОПРОС НЕ О ТРЕБОВАНИЯХ К БИЗНЕСУ' };
    else { noLink = true; router = 'giga'; }
  }
  const has = c => hits.some(h => h.id === c.id) || front.some(h => h.id === c.id) || mid.some(h => h.id === c.id);
  for (const { r, s } of near.slice(0, 2)) {
    if (s < NEAR_MIN) continue;
    if (fineQ && r.art) for (const c of await chunksByRef('koap', 'ст. ' + r.art, 2)) if (!has(c)) front.push(c);
    // норма, на которую опирается само требование (статья/пункт из каталога), — точнее, чем поиск по смыслу вопроса
    if (r.doc) {
      const sc = await sourceChunks(r.doc, lawRefs(r.law), mdl.embByCode.get(r.code), 2);
      for (const c of await hitsByIds(sc.map(x => x.id))) if (!has(c)) mid.push(c);
    }
    hints.push(`${r.t}. ${r.d} (${r.law})`);
  }
  // в вопросах об ответственности контекст шире: нужны и норма с обязанностью, и статья с санкцией, найденная по плану
  if (front.length || mid.length) hits = [...front, ...mid, ...hits].slice(0, pl.route === 'fine' ? 10 : 8);
  let mode = 'extractive', answer = '', used = [], llmError = null, sgrNone = false; const tA = Date.now(); stages.search = tA - t0 - stages.plan;
  if (hits.length && giga.enabled()) {
    try {
      const ctx = hits.map((h, i) => `[${i + 1}] ${h.doc.short}${h.ref ? ', ' + h.ref : ''}${h.doc.edition_note ? ' (ВНИМАНИЕ: документ ' + h.doc.edition_note + ')' : ''}\n${h.text.slice(0, 1500)}`).join('\n\n');
      const r = await giga.chat([{ role: 'system', content: SYSTEM + SGR }, { role: 'user', content: `Профиль компании: ${profileLine(company, profile)}\n\nФрагменты нормативных актов:\n${ctx}${hints.length ? '\n\nСправка из каталога требований сервиса (помогает понять, о чём нормы; ссылку ставь на фрагмент, а не на справку):\n- ' + hints.join('\n- ') : ''}\n\nВопрос: ${question}` }], { maxTokens: 1000 });
      if (r.text) {
        const s = parseSgr(r.text, hits.length), inText = t => [...new Set([...t.matchAll(/\[(\d+)\]/g)].map(m => +m[1]).filter(n => n >= 1 && n <= hits.length))];
        // не JSON и не оборванный JSON — обычный текст со ссылками, как раньше
        if (s) { answer = s.answer; used = s.answerable ? [...new Set([...inText(s.answer), ...s.cite])].slice(0, 5) : []; if (!s.answerable && !/не нашлось/i.test(answer)) answer = 'В базе НПА не нашлось нормы, которая прямо отвечает на вопрос. ' + answer; sgrNone = !s.answerable; }
        else if (!/^\s*[{[]/.test(r.text)) { answer = r.text; used = inText(r.text); }
        if (answer) mode = 'gigachat'; else if (process.env.RAG_DEBUG) console.log('--- ответ не разобран:\n' + r.text);
      }
    } catch (e) { llmError = e.message; }
  }
  // модель не опёрлась ни на один фрагмент — её рассуждения без ссылок не показываем, вместо них дословные цитаты
  if (answer && !used.length && !sgrNone) { if (process.env.RAG_DEBUG) console.log('--- ответ без ссылок:\n' + answer + '\n--- фрагменты: ' + hits.map(h => h.doc.code + ' ' + h.ref).join(' | ')); answer = ''; mode = 'extractive'; llmError = null; }
  if (!answer) { answer = extractive(question, hits); used = [...new Set([...answer.matchAll(/\[(\d+)\]/g)].map(m => +m[1]))]; }
  const notFound = /не нашлось/i.test(answer) && !used.length;
  if (!used.length && !notFound) used = hits.slice(0, 2).map((_, i) => i + 1);
  // перенумеруем ссылки по порядку появления
  const map = new Map(used.map((n, i) => [n, i + 1]));
  answer = answer.replace(/\[(\d+)\]/g, (m, n) => map.has(+n) ? `[${map.get(+n)}]` : '').replace(/\s+([.,;:])/g, '$1');
  const citations = used.map(n => cite(hits[n - 1]));
  // пункт чек-листа компании, к которому относится вопрос
  const mine = new Set(reqs.map(r => r.code)), link = notFound || noLink ? null : near.find(n => mine.has(n.r.code) && n.s >= NEAR_MIN), req = link ? link.r.code : null;
  const docsUsed = [...new Set(citations.map(c => c.doc))].slice(0, 3).join(', ');
  stages.answer = Date.now() - tA;
  return { answer: answer.trim(), citations, mode, req, llmError, ms: Date.now() - t0, stages, plan: { source: pl.source, route: pl.route, docs: pl.docs, queries: pl.queries },
    route: notFound ? 'ПОИСК ПО БАЗЕ НПА · ПОДХОДЯЩИХ НОРМ НЕТ' : `ПОИСК: ${hits.length} ФРАГМ. → ${docsUsed.toUpperCase()} · ${router === 'jev' ? 'JEV CHOICE · ' : router === 'giga' ? (req ? 'ПУНКТ ЧЕК-ЛИСТА · ' : 'ВНЕ ЧЕК-ЛИСТА · ') : ''}${mode === 'gigachat' ? 'GIGACHAT' : 'ЦИТАТЫ БЕЗ ГЕНЕРАЦИИ'}` };
}
