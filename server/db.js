import { DatabaseSync } from 'node:sqlite';
import * as sqliteVec from 'sqlite-vec';
import { cfg } from './config.js';

// Векторная база — расширение sqlite-vec в том же файле: таблица vec_chunks (косинусная близость, 384 измерения).
// Лексический индекс — FTS5 (BM25) по стеммированным токенам. Обе таблицы ведутся в server/vecstore.js.
export const db = new DatabaseSync(cfg.dbPath, { allowExtension: true });
sqliteVec.load(db);
db.enableLoadExtension(false);
db.exec(`
CREATE VIRTUAL TABLE IF NOT EXISTS vec_chunks USING vec0(chunk_id integer primary key, doc_id integer, embedding float[384] distance_metric=cosine);
CREATE VIRTUAL TABLE IF NOT EXISTS fts_chunks USING fts5(toks, content='', contentless_delete=1, tokenize="unicode61 remove_diacritics 0");
`);
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, pass TEXT NOT NULL, name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'user', created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS companies (
  id INTEGER PRIMARY KEY, user_id INTEGER UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL, inn TEXT NOT NULL DEFAULT '', okved TEXT NOT NULL DEFAULT '', industry TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'Владелец', employees INTEGER NOT NULL DEFAULT 0, area INTEGER NOT NULL DEFAULT 0,
  premises TEXT NOT NULL DEFAULT 'rent', flags TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS req_state (
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE, code TEXT NOT NULL,
  steps TEXT NOT NULL DEFAULT '[]', updated_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (company_id, code));

CREATE TABLE IF NOT EXISTS documents (
  id INTEGER PRIMARY KEY, code TEXT UNIQUE NOT NULL, title TEXT NOT NULL, short TEXT NOT NULL, authority TEXT NOT NULL DEFAULT '',
  source_url TEXT NOT NULL DEFAULT '', origin TEXT NOT NULL DEFAULT 'seed', content_hash TEXT NOT NULL DEFAULT '',
  edition_note TEXT NOT NULL DEFAULT '', valid_until TEXT, fetched_at TEXT, checked_at TEXT, chunk_count INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY, doc_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE, pos INTEGER NOT NULL,
  ref TEXT NOT NULL DEFAULT '', heading TEXT NOT NULL DEFAULT '', text TEXT NOT NULL, hash TEXT NOT NULL, emb BLOB);
CREATE INDEX IF NOT EXISTS chunks_doc ON chunks(doc_id, pos);
CREATE INDEX IF NOT EXISTS chunks_ref ON chunks(ref, doc_id);
CREATE TABLE IF NOT EXISTS doc_changes (
  id INTEGER PRIMARY KEY, doc_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE, detected_at TEXT NOT NULL DEFAULT (datetime('now')),
  added INTEGER NOT NULL, removed INTEGER NOT NULL, refs TEXT NOT NULL DEFAULT '[]', sample TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS publications (
  eo TEXT PRIMARY KEY, title TEXT NOT NULL, published TEXT NOT NULL, url TEXT NOT NULL, emb BLOB, seen_at TEXT NOT NULL DEFAULT (datetime('now')));

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY, company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE, kind TEXT NOT NULL,
  title TEXT NOT NULL, body TEXT NOT NULL, todo TEXT NOT NULL DEFAULT '', req_code TEXT, url TEXT, dedup TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')), read_at TEXT, sent_at TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS notif_dedup ON notifications(company_id, dedup);
CREATE TABLE IF NOT EXISTS notif_settings (
  company_id INTEGER PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE, json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS chats (
  id INTEGER PRIMARY KEY, company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE, question TEXT NOT NULL,
  answer TEXT NOT NULL, citations TEXT NOT NULL, mode TEXT NOT NULL, ms INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS bank_apps (
  id INTEGER PRIMARY KEY, company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE, number TEXT NOT NULL,
  items TEXT NOT NULL, total INTEGER NOT NULL, product TEXT NOT NULL, insurance INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`);

export const q = {
  get: (sql, ...a) => db.prepare(sql).get(...a),
  all: (sql, ...a) => db.prepare(sql).all(...a),
  run: (sql, ...a) => db.prepare(sql).run(...a),
};
export const kv = {
  get: (k, d = null) => { const r = q.get('SELECT v FROM kv WHERE k = ?', k); return r ? JSON.parse(r.v) : d; },
  set: (k, v) => q.run('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, JSON.stringify(v)),
};
export const tx = fn => { db.exec('BEGIN'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };

export const f32ToBlob = a => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
export const blobToF32 = b => new Float32Array(new Uint8Array(b).slice().buffer);
