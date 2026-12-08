// Гибридный поиск по базе НПА в Supabase:
// векторный (pgvector, косинусная близость) + лексический (tsvector, русская морфология), слияние рангов (RRF).
// Функции асинхронные: данные лежат в Postgres, доступ — через PostgREST.
import * as sb from './supabase.js';
import { embed, embedOne, dot } from './embed.js';

let docs = null, docsList = null, st = null;
export function invalidate() { docs = null; docsList = null; st = null; }

const DOC_FIELDS = 'id,code,short,title,source_url,edition_note';

async function docMap() {
  if (!docs) docs = new Map((await sb.select(`documents?select=${DOC_FIELDS}&order=id`)).map(d => [d.id, d]));
  return docs;
}
const docByCode = (map, code) => { for (const d of map.values()) if (d.code === code) return d; return null; };

const hit = (r, map) => ({ id: r.id, doc: map.get(r.doc_id), pos: r.pos, ref: r.ref, heading: r.heading, text: r.text });

export async function stats() {
  if (!st) st = { docs: await sb.count('documents'), chunks: await sb.count('chunks', 'embedding=not.is.null') };
  return st;
}

const rowsByIds = (ids, emb = false) => ids.length
  ? sb.select(`chunks?select=id,doc_id,pos,ref,heading,text${emb ? ',embedding' : ''}&id=in.(${ids.map(Number).join(',')})`)
  : Promise.resolve([]);

export async function hitsByIds(ids) {
  const map = await docMap(), m = new Map((await rowsByIds(ids)).map(r => [r.id, hit(r, map)]));
  return ids.map(i => m.get(i)).filter(h => h && h.doc);
}

// фрагменты акта по точной ссылке («ст. 20.4») в порядке текста
export async function chunksByRef(docCode, ref, limit = 2) {
  const map = await docMap(), d = docByCode(map, docCode); if (!d) return [];
  const prefix = ref + '–';
  const rows = await sb.select(`chunks?select=id,doc_id,pos,ref,heading,text&doc_id=eq.${d.id}&ref=like.${encodeURIComponent(ref)}*&order=pos&limit=500`);
  return rows.filter(r => r.ref === ref || r.ref.startsWith(prefix)).slice(0, limit).map(r => hit(r, map));
}

export async function allDocs() {
  const map = await docMap();
  return docsList ??= Object.assign([...map.values()], { src: map });
}

// коды актов, в которых есть фрагмент с такой ссылкой («ст. 136»)
export async function refDocs(ref) {
  const map = await docMap(), prefix = ref + '–';
  const rows = await sb.select(`chunks?select=doc_id,ref&ref=like.${encodeURIComponent(ref)}*&limit=2000`);
  const ids = new Set(rows.filter(r => r.ref === ref || r.ref.startsWith(prefix)).map(r => r.doc_id));
  return [...ids].map(id => map.get(id)?.code).filter(Boolean);
}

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

// векторный поиск: match_chunks (HNSW) отдаёт готовую близость в score
const vecHits = (emb, k, docId = null) =>
  sb.rpc('match_chunks', { query_embedding: sb.vecText(emb), match_count: k, doc_ids: docId == null ? null : [docId] });

// лексический поиск: search_chunks (tsvector + websearch_to_tsquery)
const lexIds = async (text, limit) => (await sb.rpc('search_chunks', { query: text, match_count: limit })).map(r => Number(r.id));
const lexIdsIn = async (text, docId, limit) => (await sb.rpc('search_chunks', { query: text, match_count: limit, doc_ids: [docId] })).map(r => Number(r.id));

// Акты-кандидаты для плана поиска. Когда актов в базе больше, чем помещается в запрос к модели, ей показывают не весь
// список, а n актов, фрагменты которых ближе всего к вопросу (по смыслу и по словам). Возвращает коды актов по убыванию
// близости либо null, если база мала и модель может увидеть её целиком.
export async function candidateDocs(query, qEmb, n = 40, force = false) {
  const map = await docMap(); if (!force && map.size <= n) return null;
  const KC = 150, score = new Map(), seen = new Map();
  // от каждого акта в каждом источнике считаются три лучших фрагмента — иначе длинные кодексы вытесняют короткие акты
  const add = rows => rows.forEach(([docId], rank) => { const c = seen.get(docId) || 0; if (c >= 3) return; seen.set(docId, c + 1); score.set(docId, (score.get(docId) || 0) + 1 / (60 + rank)); });
  add((await vecHits(qEmb, KC)).map(r => [r.doc_id])); seen.clear();
  const ids = await lexIds(expand(query), KC);
  if (ids.length) {
    const docOf = new Map((await sb.select(`chunks?select=id,doc_id&id=in.(${ids.join(',')})`)).map(r => [r.id, r.doc_id]));
    add(ids.map(id => [docOf.get(id)]));
  }
  return [...score].sort((a, b) => b[1] - a[1]).map(([id]) => map.get(id)).filter(d => d && !d.edition_note).slice(0, n).map(d => d.code);
}

// boostDocs — коды актов, на которые ссылаются применимые к компании требования (персонализация выдачи).
// plan — план поиска (server/planner.js): { docs: коды актов, arts: [{ doc, ref }], queries: уточняющие запросы }.
export async function search(query, { k = 8, boostDocs = null, qEmb = null, plan = null } = {}) {
  const map = await docMap(); if (!map.size) return [];
  const qx = expand(query); qEmb ??= await embedOne(qx, 'query');
  const [vecRows, lexAll] = await Promise.all([vecHits(qEmb, K), lexIds(qx, K)]);
  const vec = vecRows.map(r => [Number(r.id), Number(r.score)]);
  const targets = (plan?.docs || []).map(c => docByCode(map, c)).filter(Boolean).slice(0, 3), queries = (plan?.queries || []).slice(0, 3);
  const fused = new Map(), add = (ids, w) => ids.forEach((id, rank) => fused.set(id, (fused.get(id) || 0) + w / (60 + rank)));
  add(vec.map(r => r[0]), WT.vec); add(lexAll, WT.lex);
  // запросы внутри актов из плана и уточняющие запросы независимы — идём к базе параллельно, а не по очереди
  if (targets.length) {
    const scoped = await Promise.all(targets.map(d => Promise.all([vecHits(qEmb, SCOPED_K, d.id), lexIdsIn(qx, d.id, SCOPED_K)])));
    targets.forEach((d, i) => { add(scoped[i][0].map(r => Number(r.id)), WT.scopedVec); add(scoped[i][1], WT.scopedLex); });
  }
  if (queries.length) for (const ids of await Promise.all(queries.map(x => lexIds(expand(x), K)))) add(ids, WT.query);
  // уточняющие запросы написаны языком актов — ими ищем по смыслу внутри выбранных актов (в разговорном вопросе этих слов нет)
  if (targets.length && queries.length) {
    const embs = await embed(queries.map(expand), 'query');
    const per = await Promise.all(embs.map(e => Promise.all(targets.map(d => vecHits(e, SCOPED_K, d.id)))));
    per.flat().forEach(rows => add(rows.map(r => Number(r.id)), WT.query));
  }
  const exact = new Set();
  for (const a of plan?.arts || []) { const ids = (await chunksByRef(a.doc, a.ref, 3)).map(c => c.id); ids.forEach(id => exact.add(id)); add(ids, WT.art); }
  const cos = new Map(vec), rows = new Map((await rowsByIds([...fused.keys()], true)).map(r => [r.id, r]));
  const out = [...fused].map(([id, s]) => { const r = rows.get(id), h = r && hit(r, map); if (!h || !h.doc) return null;
    return { ...h, score: s * (boostDocs?.has(h.doc.code) ? 1.25 : 1) * (h.doc.edition_note ? .6 : 1), cos: cos.get(id) ?? dot(qEmb, sb.parseVec(r.embedding) || new Float32Array(384)) }; }).filter(Boolean).sort((x, y) => y.score - x.score);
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

export async function chunkById(id) {
  const r = await sb.one(`chunks?select=id,ref,heading,text,pos,doc_id,documents(code,short,title,source_url,edition_note)&id=eq.${Number(id)}`);
  if (!r) return null;
  const { documents: d, doc_id, ...c } = r;
  return { ...c, code: d?.code, short: d?.short, title: d?.title, source_url: d?.source_url, edition_note: d?.edition_note };
}

// Фрагмент акта для карточки требования: статья/пункт из ссылки требования; если номер встречается несколько раз
// (постановление и утверждённые им правила нумеруются отдельно) — берётся ближайший по смыслу к тексту требования.
export async function sourceChunks(docCode, refs, reqEmb, limit = 2) {
  const map = await docMap(), d = docByCode(map, docCode); if (!d) return [];
  const arts = refs.filter(r => r.kind === 'ст').map(r => 'ст. ' + r.num), pts = refs.filter(r => r.kind !== 'ст'); let cand = [];
  if (arts.length) {
    const list = arts.map(a => encodeURIComponent(a)).join(',');
    cand = await sb.select(`chunks?select=id,pos,ref,heading,text&doc_id=eq.${d.id}&ref=in.(${list})&order=pos`);
  }
  if (pts.length) {
    const all = await sb.select(`chunks?select=id,pos,ref,heading,text&doc_id=eq.${d.id}&order=pos&limit=5000`);
    cand = cand.concat(all.filter(c => pts.some(({ num }) =>
      c.ref === 'п. ' + num || c.ref.startsWith('п. ' + num + '–') || new RegExp(`(^|\\n)${num.replace(/[.()]/g, '\\$&')}\\. `).test(c.text))));
  }
  if (!cand.length) {
    if (!reqEmb) return [];
    const near = (await vecHits(reqEmb, 1, d.id))[0];
    if (!near) return [];
    const c = await sb.one(`chunks?select=id,ref,heading,text&id=eq.${Number(near.id)}`);
    return c ? [{ ...c, approx: true }] : [];
  }
  let best = cand[0];
  if (reqEmb && cand.length > 1) {
    const em = new Map((await sb.select(`chunks?select=id,embedding&id=in.(${cand.map(c => c.id).join(',')})`))
      .map(r => [r.id, sb.parseVec(r.embedding)]));
    best = cand.map(c => [c, em.get(c.id) ? dot(reqEmb, em.get(c.id)) : -1]).sort((a, b) => b[1] - a[1])[0][0];
  }
  const tail = await sb.select(`chunks?select=id,pos,ref,heading,text&doc_id=eq.${d.id}&pos=gt.${best.pos}&pos=lt.${best.pos + limit}&ref=eq.${encodeURIComponent(best.ref)}&order=pos`);
  return [best, ...tail].map(c => ({ id: c.id, ref: c.ref, heading: c.heading, text: c.text }));
}

// «ППР РФ № 1479 · п. 60, прил. 1; 152-ФЗ · ст. 22» → ссылки на статьи/пункты акта из базы (первая часть со ссылкой)
export function lawRefs(law) {
  const part = law.split(';').find(x => /(ст|п)\.\s*\d/.test(x)) || '';
  return [...part.matchAll(/(ст|п)\.\s*((?:\d[\d.]*(?:,\s*)?)+)/g)].flatMap(m => m[2].split(',').map(n => ({ kind: m[1], num: n.trim().replace(/\.$/, '') })).filter(x => x.num));
}
