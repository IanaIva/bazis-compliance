// Гибридный поиск по базе НПА: векторный (sqlite-vec, косинусная близость) + лексический (FTS5, BM25), слияние рангов (RRF).
import { q, blobToF32 } from './db.js';
import { embed, embedOne, dot } from './embed.js';
import { ftsQuery, vecBlob, ensureIndex } from './vecstore.js';

let docs = null, st = null, ready = false;
export function invalidate() { docs = null; st = null; }
const docMap = () => docs ??= new Map(q.all('SELECT id, code, short, title, source_url, edition_note FROM documents').map(d => [d.id, d]));
const docByCode = code => { for (const d of docMap().values()) if (d.code === code) return d; return null; };
const init = () => { if (!ready) { ensureIndex(m => console.log(m)); ready = true; } };
export const stats = () => { init(); return st ??= { docs: q.get('SELECT count(*) n FROM documents').n, chunks: q.get('SELECT count(*) n FROM vec_chunks').n }; };

const hit = r => ({ id: r.id, doc: docMap().get(r.doc_id), pos: r.pos, ref: r.ref, heading: r.heading, text: r.text });
const rowsByIds = (ids, emb = false) => ids.length ? q.all(`SELECT id, doc_id, pos, ref, heading, text${emb ? ', emb' : ''} FROM chunks WHERE id IN (${ids.map(Number).join(',')})`) : [];
export const hitsByIds = ids => { const m = new Map(rowsByIds(ids).map(r => [r.id, hit(r)])); return ids.map(i => m.get(i)).filter(h => h && h.doc); };
// фрагменты акта по точной ссылке («ст. 20.4») в порядке текста
export function chunksByRef(docCode, ref, limit = 2) {
  const d = docByCode(docCode); if (!d) return [];
  return q.all('SELECT id, doc_id, pos, ref, heading, text FROM chunks WHERE doc_id = ? AND (ref = ? OR ref LIKE ?) ORDER BY pos LIMIT ?', d.id, ref, ref + '–%', limit).map(hit);
}
export const allDocs = () => { docMap(); return allDocs.list?.src === docs ? allDocs.list : (allDocs.list = Object.assign([...docs.values()], { src: docs })); };
// коды актов, в которых есть фрагмент с такой ссылкой («ст. 136»)
export const refDocs = ref => q.all('SELECT DISTINCT doc_id FROM chunks WHERE ref = ? OR ref LIKE ?', ref, ref + '–%').map(r => docMap().get(r.doc_id)?.code).filter(Boolean);

// Расширение запроса: разговорные слова и сокращения → формулировки, которыми написаны акты.
const W = s => new RegExp('(?<![а-яё])(?:' + s + ')', 'i');
const SYN = [
  [W('соут(?![а-яё])|спецоценк'), 'специальная оценка условий труда'], [W('ккт(?![а-яё])|касс|чек'), 'контрольно-кассовая техника кассовый чек расчет'],
  [W('пдн(?![а-яё])'), 'персональные данные'], [W('сиз(?![а-яё])|спецодежд'), 'средства индивидуальной защиты'], [W('ркн(?![а-яё])'), 'Роскомнадзор уполномоченный орган по защите прав субъектов персональных данных'],
  [W('медкниж|медосмотр'), 'личная медицинская книжка медицинский осмотр работников'], [W('тко(?![а-яё])|мусор'), 'твердые коммунальные отходы региональный оператор'],
  [W('вывеск'), 'информационная конструкция вывеска'], [W('язык'), 'государственный язык Российской Федерации информация для потребителей'],
  [W('егаис(?![а-яё])'), 'единая государственная автоматизированная информационная система учета алкогольной продукции'],
  [W('бариста|официант|повар'), 'работник организации общественного питания'], [W('кафе|ресторан|общепит|кофейн'), 'организация общественного питания'],
  [W('салон|парикмахер|маникюр'), 'парикмахерские и косметические услуги'], [W('огнетушител'), 'первичные средства пожаротушения огнетушители'],
  [W('зарплат'), 'заработная плата'], [W('отпуск'), 'ежегодный оплачиваемый отпуск'], [W('иностран|мигрант'), 'иностранный гражданин трудовая деятельность уведомление'],
  [W('усн(?![а-яё])|упрощенк'), 'упрощенная система налогообложения'], [W('ндс(?![а-яё])'), 'налог на добавленную стоимость'], [W('ндфл(?![а-яё])'), 'налог на доходы физических лиц'],
  [W('самозанят'), 'налог на профессиональный доход'], [W('больничн'), 'пособие по временной нетрудоспособности'], [W('декрет'), 'отпуск по беременности и родам пособие'],
];
export const expand = q => q + SYN.filter(([re]) => re.test(q)).map(([, x]) => ' ' + x).join('');

const K = 40;
// Веса источников при слиянии рангов. Поиск внутри актов, выбранных планировщиком, и точная ссылка на статью весят больше
// поиска по всей базе; уточняющие запросы только подтягивают найденное и добавляют новое с меньшим весом.
const WT = { vec: 1, lex: 1, scopedVec: 1, scopedLex: .5, query: .5, art: 4 };
const SCOPED_K = 8;
const lexIds = (text, limit) => { const fq = ftsQuery(text); return fq ? q.all(`SELECT rowid id FROM fts_chunks WHERE fts_chunks MATCH ? ORDER BY rank LIMIT ${+limit}`, fq).map(r => r.id) : []; };
// лексический поиск внутри одного акта (на большой базе фрагменты нужного акта могут не попасть в общий топ)
const lexIdsIn = (text, docId, limit) => { const fq = ftsQuery(text); return fq ? q.all(`SELECT rowid id FROM fts_chunks WHERE fts_chunks MATCH ? AND rowid IN (SELECT id FROM chunks WHERE doc_id = ?) ORDER BY rank LIMIT ${+limit}`, fq, docId).map(r => r.id) : []; };

// Акты-кандидаты для плана поиска. Когда актов в базе больше, чем помещается в запрос к модели, ей показывают не весь
// список, а n актов, фрагменты которых ближе всего к вопросу (по смыслу и по словам). Возвращает коды актов по убыванию
// близости либо null, если база мала и модель может увидеть её целиком.
export function candidateDocs(query, qEmb, n = 40, force = false) {
  init(); if (!force && docMap().size <= n) return null;
  const KC = 150, score = new Map(), seen = new Map();
  // от каждого акта в каждом источнике считаются три лучших фрагмента — иначе длинные кодексы вытесняют короткие акты
  const add = rows => rows.forEach(([docId], rank) => { const c = seen.get(docId) || 0; if (c >= 3) return; seen.set(docId, c + 1); score.set(docId, (score.get(docId) || 0) + 1 / (60 + rank)); });
  add(q.all(`SELECT chunk_id id, doc_id FROM vec_chunks WHERE embedding MATCH ? AND k = ${KC}`, vecBlob(qEmb)).map(r => [Number(r.doc_id)])); seen.clear();
  const ids = lexIds(expand(query), KC);
  if (ids.length) { const docOf = new Map(q.all(`SELECT id, doc_id FROM chunks WHERE id IN (${ids.join(',')})`).map(r => [r.id, r.doc_id])); add(ids.map(id => [docOf.get(id)])); }
  return [...score].sort((a, b) => b[1] - a[1]).map(([id]) => docMap().get(id)).filter(d => d && !d.edition_note).slice(0, n).map(d => d.code);
}
// boostDocs — коды актов, на которые ссылаются применимые к компании требования (персонализация выдачи).
// plan — план поиска (server/planner.js): { docs: коды актов, arts: [{ doc, ref }], queries: уточняющие запросы }.
export async function search(query, { k = 8, boostDocs = null, qEmb = null, plan = null } = {}) {
  init(); if (!stats().chunks) return [];
  const qx = expand(query); qEmb ??= await embedOne(qx, 'query');
  const vec = q.all(`SELECT chunk_id id, distance FROM vec_chunks WHERE embedding MATCH ? AND k = ${K}`, vecBlob(qEmb)).map(r => [r.id, 1 - r.distance]);
  const targets = (plan?.docs || []).map(docByCode).filter(Boolean).slice(0, 3), queries = (plan?.queries || []).slice(0, 3);
  const lexAll = lexIds(qx, K);
  const fused = new Map(), add = (ids, w) => ids.forEach((id, rank) => fused.set(id, (fused.get(id) || 0) + w / (60 + rank)));
  add(vec.map(r => r[0]), WT.vec); add(lexAll, WT.lex);
  if (targets.length) {
    for (const d of targets) {
      add(q.all(`SELECT chunk_id id FROM vec_chunks WHERE embedding MATCH ? AND k = ${SCOPED_K} AND doc_id = ?`, vecBlob(qEmb), BigInt(d.id)).map(r => r.id), WT.scopedVec);
      add(lexIdsIn(qx, d.id, SCOPED_K), WT.scopedLex);
    }
  }
  for (const x of queries) add(lexIds(expand(x), K), WT.query);
  // уточняющие запросы написаны языком актов — ими ищем по смыслу внутри выбранных актов (в разговорном вопросе этих слов нет)
  if (targets.length && queries.length) for (const e of await embed(queries.map(expand), 'query')) for (const d of targets)
    add(q.all(`SELECT chunk_id id FROM vec_chunks WHERE embedding MATCH ? AND k = ${SCOPED_K} AND doc_id = ?`, vecBlob(e), BigInt(d.id)).map(r => r.id), WT.query);
  const exact = new Set();
  for (const a of plan?.arts || []) { const ids = chunksByRef(a.doc, a.ref, 3).map(c => c.id); ids.forEach(id => exact.add(id)); add(ids, WT.art); }
  const cos = new Map(vec), rows = new Map(rowsByIds([...fused.keys()], true).map(r => [r.id, r]));
  const out = [...fused].map(([id, s]) => { const r = rows.get(id), h = r && hit(r); if (!h || !h.doc) return null;
    return { ...h, score: s * (boostDocs?.has(h.doc.code) ? 1.25 : 1) * (h.doc.edition_note ? .6 : 1), cos: cos.get(id) ?? dot(qEmb, blobToF32(r.emb)) }; }).filter(Boolean).sort((x, y) => y.score - x.score);
  // не больше двух фрагментов из одной статьи, чтобы в контекст попали разные нормы (названная в вопросе статья — до трёх)
  const per = new Map(), res = [];
  for (const c of out) { const key = c.doc.code + '|' + c.ref; const n = per.get(key) || 0; if (n >= (exact.has(c.id) ? 3 : 2)) continue; per.set(key, n + 1); res.push(c); if (res.length >= k) break; }
  // каждый акт из плана представлен хотя бы двумя фрагментами: вопрос об ответственности требует и нормы, и санкции
  for (const d of targets) {
    const spare = out.filter(c => c.doc.id === d.id && !res.includes(c)).slice(0, Math.max(0, 2 - res.filter(c => c.doc.id === d.id).length));
    for (const c of spare) { let i = res.length - 1; while (i >= 0 && (targets.some(t => t.id === res[i].doc.id) || exact.has(res[i].id))) i--; if (i < 1) break; res[i] = c; }
  }
  res.maxCos = vec[0]?.[1] ?? 0; // близость лучшего фрагмента всей базы к вопросу
  return res;
}

export function chunkById(id) {
  const c = q.get('SELECT c.id, c.ref, c.heading, c.text, c.pos, d.code, d.short, d.title, d.source_url, d.edition_note FROM chunks c JOIN documents d ON d.id = c.doc_id WHERE c.id = ?', id);
  return c || null;
}
// Фрагмент акта для карточки требования: статья/пункт из ссылки требования; если номер встречается несколько раз
// (постановление и утверждённые им правила нумеруются отдельно) — берётся ближайший по смыслу к тексту требования.
export function sourceChunks(docCode, refs, reqEmb, limit = 2) {
  init(); const d = docByCode(docCode); if (!d) return [];
  const arts = refs.filter(r => r.kind === 'ст').map(r => 'ст. ' + r.num), pts = refs.filter(r => r.kind !== 'ст'); let cand = [];
  if (arts.length) cand = q.all(`SELECT id, pos, ref, heading, text FROM chunks WHERE doc_id = ? AND ref IN (${arts.map(() => '?').join(',')}) ORDER BY pos`, d.id, ...arts);
  if (pts.length) cand = cand.concat(q.all('SELECT id, pos, ref, heading, text FROM chunks WHERE doc_id = ? ORDER BY pos', d.id).filter(c => pts.some(({ num }) =>
    c.ref === 'п. ' + num || c.ref.startsWith('п. ' + num + '–') || new RegExp(`(^|\\n)${num.replace(/[.()]/g, '\\$&')}\\. `).test(c.text))));
  if (!cand.length) {
    if (!reqEmb) return [];
    const near = q.get('SELECT chunk_id id FROM vec_chunks WHERE embedding MATCH ? AND k = 1 AND doc_id = ?', vecBlob(reqEmb), BigInt(d.id));
    const c = near && q.get('SELECT id, ref, heading, text FROM chunks WHERE id = ?', near.id);
    return c ? [{ ...c, approx: true }] : [];
  }
  let best = cand[0];
  if (reqEmb && cand.length > 1) { const em = new Map(q.all(`SELECT id, emb FROM chunks WHERE id IN (${cand.map(c => c.id).join(',')})`).map(r => [r.id, blobToF32(r.emb)]));
    best = cand.map(c => [c, dot(reqEmb, em.get(c.id))]).sort((a, b) => b[1] - a[1])[0][0]; }
  const tail = q.all('SELECT id, pos, ref, heading, text FROM chunks WHERE doc_id = ? AND pos > ? AND pos < ? AND ref = ? ORDER BY pos', d.id, best.pos, best.pos + limit, best.ref);
  return [best, ...tail].map(c => ({ id: c.id, ref: c.ref, heading: c.heading, text: c.text }));
}

// «ППР РФ № 1479 · п. 60, прил. 1; 152-ФЗ · ст. 22» → ссылки на статьи/пункты акта из базы (первая часть со ссылкой)
export function lawRefs(law) {
  const part = law.split(';').find(x => /(ст|п)\.\s*\d/.test(x)) || '';
  return [...part.matchAll(/(ст|п)\.\s*((?:\d[\d.]*(?:,\s*)?)+)/g)].flatMap(m => m[2].split(',').map(n => ({ kind: m[1], num: n.trim().replace(/\.$/, '') })).filter(x => x.num));
}
