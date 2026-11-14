// Ведение векторной базы (sqlite-vec) и лексического индекса (FTS5) по фрагментам актов.
// Источник истины — таблица chunks; индексы обновляются при записи и удалении документа и могут быть пересобраны целиком.
import { db, q, tx } from './db.js';
import { tokenize } from './text.js';

// токены уже стеммированы; номера статей и актов («5.27.1», «152-фз») склеиваются в одно слово, чтобы искаться точно
export const ftsTokens = s => tokenize(s).map(t => t.replace(/[.\-/]/g, 'z'));
export const ftsQuery = s => [...new Set(ftsTokens(s))].map(t => `"${t}"`).join(' OR ');
export const vecBlob = a => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);

function dropRows(ids) {
  const dv = db.prepare('DELETE FROM vec_chunks WHERE chunk_id = ?'), df = db.prepare('DELETE FROM fts_chunks WHERE rowid = ?');
  for (const id of ids) { dv.run(BigInt(id)); df.run(BigInt(id)); }
}
// вызывать ДО удаления строк chunks документа
export function dropDocIndex(docId) { dropRows(q.all('SELECT id FROM chunks WHERE doc_id = ?', docId).map(r => r.id)); }

function addRows(rows, short) {
  const iv = db.prepare('INSERT INTO vec_chunks (chunk_id, doc_id, embedding) VALUES (?,?,?)'), fi = db.prepare('INSERT INTO fts_chunks (rowid, toks) VALUES (?,?)');
  for (const r of rows) { if (!r.emb) continue; iv.run(BigInt(r.id), BigInt(r.doc_id), new Uint8Array(r.emb)); fi.run(BigInt(r.id), ftsTokens(`${short} ${r.heading} ${r.text}`).join(' ')); }
}
// вызывать ПОСЛЕ записи строк chunks документа
export function indexDoc(docId) {
  const d = q.get('SELECT short FROM documents WHERE id = ?', docId); if (!d) return;
  addRows(q.all('SELECT id, doc_id, heading, text, emb FROM chunks WHERE doc_id = ?', docId), d.short);
}

export const indexCounts = () => ({ chunks: q.get('SELECT count(*) n FROM chunks WHERE emb IS NOT NULL').n, vec: q.get('SELECT count(*) n FROM vec_chunks').n, fts: q.get('SELECT count(*) n FROM fts_chunks').n });
export function reindexAll(log = () => {}) {
  db.exec(`DROP TABLE IF EXISTS vec_chunks; DROP TABLE IF EXISTS fts_chunks;
    CREATE VIRTUAL TABLE vec_chunks USING vec0(chunk_id integer primary key, doc_id integer, embedding float[384] distance_metric=cosine);
    CREATE VIRTUAL TABLE fts_chunks USING fts5(toks, content='', contentless_delete=1, tokenize="unicode61 remove_diacritics 0");`);
  for (const d of q.all('SELECT id, short FROM documents')) tx(() => indexDoc(d.id));
  const c = indexCounts(); log(`Векторная база пересобрана: ${c.vec} векторов, ${c.fts} записей лексического индекса`); return c;
}
// при запуске: если индексы не соответствуют таблице фрагментов (первая установка расширения, сбой) — пересобрать
export function ensureIndex(log = () => {}) { const c = indexCounts(); if (c.vec !== c.chunks || c.fts !== c.chunks) return reindexAll(log); return c; }
