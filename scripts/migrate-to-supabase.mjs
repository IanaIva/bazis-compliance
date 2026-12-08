#!/usr/bin/env node
// Перенос данных из локальной SQLite (data/app.db) в Supabase.
//
//   node scripts/migrate-to-supabase.mjs          # перенести всё
//   node scripts/migrate-to-supabase.mjs --dry    # только посчитать строки
//
// Требует в .env:
//   SUPABASE_URL=https://hfxwxrlybttvmzggfjbt.supabase.co
//   SUPABASE_SECRET_KEY=sb_secret_...            (Dashboard → Project Settings → API keys)
//
// Перед запуском примените supabase/migrations/20261205000000_init.sql.
// Скрипт идемпотентен: повторный запуск перезаписывает строки по первичному ключу.

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
try { process.loadEnvFile(path.join(ROOT, '.env')); } catch { /* .env необязателен */ }

const DRY = process.argv.includes('--dry');
const BASE = (process.env.SUPABASE_URL || 'https://hfxwxrlybttvmzggfjbt.supabase.co').replace(/\/+$/, '');
const KEY = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';

if (!DRY && !KEY) {
  console.error('Нет SUPABASE_SECRET_KEY в .env — без серверного ключа запись невозможна.');
  process.exit(1);
}

const db = new DatabaseSync(path.join(ROOT, 'data', 'app.db'), { readOnly: true });
const rows = sql => db.prepare(sql).all();

// ── преобразования ─────────────────────────────────────────────────────────

const ts = v => {
  if (v == null || v === '') return null;
  const s = String(v).trim().replace(' ', 'T');
  const d = new Date(/[Zz]|[+-]\d\d:?\d\d$/.test(s) ? s : s + 'Z');
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

const json = (v, fallback) => {
  if (v == null || v === '') return fallback;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return fallback; }
};

// Float32 BLOB → текст pgvector: [0.012345,-0.004321,...]
const vec = blob => {
  if (!blob) return null;
  const u8 = blob instanceof Uint8Array ? blob : new Uint8Array(blob);
  const ab = new Uint8Array(u8.byteLength);
  ab.set(u8);
  const f = new Float32Array(ab.buffer);
  const out = new Array(f.length);
  for (let i = 0; i < f.length; i++) out[i] = Math.round(f[i] * 1e6) / 1e6;
  return '[' + out.join(',') + ']';
};

// ── REST ───────────────────────────────────────────────────────────────────

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function upsert(table, batch) {
  for (let attempt = 1; attempt <= 5; attempt++) {
    const res = await fetch(`${BASE}/rest/v1/${table}`, {
      method: 'POST',
      headers: {
        apikey: KEY,
        Authorization: `Bearer ${KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=minimal',
      },
      body: JSON.stringify(batch),
    });
    if (res.ok) return;
    const body = await res.text();
    if ((res.status === 429 || res.status >= 500) && attempt < 5) {
      await sleep(500 * 2 ** attempt);
      continue;
    }
    throw new Error(`${table}: HTTP ${res.status} — ${body.slice(0, 500)}`);
  }
}

async function rpc(fn) {
  const res = await fetch(`${BASE}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: '{}',
  });
  if (!res.ok) throw new Error(`rpc ${fn}: HTTP ${res.status} — ${(await res.text()).slice(0, 300)}`);
}

async function count(table) {
  const res = await fetch(`${BASE}/rest/v1/${table}?select=*`, {
    method: 'HEAD',
    headers: { apikey: KEY, Authorization: `Bearer ${KEY}`, Prefer: 'count=exact', Range: '0-0' },
  });
  const cr = res.headers.get('content-range') || '';
  return Number(cr.split('/')[1] ?? NaN);
}

async function load(table, source, size = 500) {
  const data = source();
  if (DRY) { console.log(`${table.padEnd(16)} ${String(data.length).padStart(7)} строк (dry-run)`); return; }
  process.stdout.write(`${table.padEnd(16)} ${String(data.length).padStart(7)} строк … `);
  const t0 = Date.now();
  for (let i = 0; i < data.length; i += size) {
    await upsert(table, data.slice(i, i + size));
    process.stdout.write('.');
  }
  console.log(` готово за ${((Date.now() - t0) / 1000).toFixed(1)} с`);
}

// ── источники данных ───────────────────────────────────────────────────────

const sources = {
  users: () => rows('SELECT * FROM users').map(r => ({
    id: r.id, email: r.email, pass: r.pass, name: r.name, role: r.role, created_at: ts(r.created_at),
  })),

  companies: () => rows('SELECT * FROM companies').map(r => ({
    id: r.id, user_id: r.user_id, name: r.name, inn: r.inn, okved: r.okved, industry: r.industry,
    role: r.role, employees: r.employees, area: r.area, premises: r.premises,
    flags: json(r.flags, {}), updated_at: ts(r.updated_at),
  })),

  req_state: () => rows('SELECT * FROM req_state').map(r => ({
    company_id: r.company_id, code: r.code, steps: json(r.steps, []), updated_at: ts(r.updated_at),
  })),

  sessions: () => rows('SELECT * FROM sessions').map(r => ({
    token: r.token, user_id: r.user_id, expires: ts(r.expires),
  })),

  documents: () => rows('SELECT * FROM documents').map(r => ({
    id: r.id, code: r.code, title: r.title, short: r.short, authority: r.authority,
    source_url: r.source_url, origin: r.origin, content_hash: r.content_hash,
    edition_note: r.edition_note, valid_until: r.valid_until || null,
    fetched_at: ts(r.fetched_at), checked_at: ts(r.checked_at), chunk_count: r.chunk_count,
  })),

  chunks: () => rows('SELECT id, doc_id, pos, ref, heading, text, hash, emb FROM chunks').map(r => ({
    id: r.id, doc_id: r.doc_id, pos: r.pos, ref: r.ref, heading: r.heading,
    text: r.text, hash: r.hash, embedding: vec(r.emb),
  })),

  doc_changes: () => rows('SELECT * FROM doc_changes').map(r => ({
    id: r.id, doc_id: r.doc_id, detected_at: ts(r.detected_at),
    added: r.added, removed: r.removed, refs: json(r.refs, []), sample: r.sample,
  })),

  publications: () => rows('SELECT * FROM publications').map(r => ({
    eo: r.eo, title: r.title, published: r.published, url: r.url,
    embedding: vec(r.emb), seen_at: ts(r.seen_at),
  })),

  notifications: () => rows('SELECT * FROM notifications').map(r => ({
    id: r.id, company_id: r.company_id, kind: r.kind, title: r.title, body: r.body,
    todo: r.todo, req_code: r.req_code, url: r.url, dedup: r.dedup,
    created_at: ts(r.created_at), read_at: ts(r.read_at), sent_at: ts(r.sent_at),
  })),

  notif_settings: () => rows('SELECT * FROM notif_settings').map(r => ({
    company_id: r.company_id, data: json(r.json, {}),
  })),

  chats: () => rows('SELECT * FROM chats').map(r => ({
    id: r.id, company_id: r.company_id, question: r.question, answer: r.answer,
    citations: json(r.citations, []), mode: r.mode, ms: r.ms, created_at: ts(r.created_at),
  })),

  bank_apps: () => rows('SELECT * FROM bank_apps').map(r => ({
    id: r.id, company_id: r.company_id, number: r.number, items: json(r.items, []),
    total: r.total, product: r.product, insurance: r.insurance, created_at: ts(r.created_at),
  })),

  kv: () => rows('SELECT * FROM kv').map(r => ({ k: r.k, v: json(r.v, null) })),
};

// Порядок важен: родительские таблицы раньше дочерних (внешние ключи).
const ORDER = [
  'users', 'companies', 'req_state', 'sessions',
  'documents', 'chunks',
  'doc_changes', 'publications',
  'notifications', 'notif_settings', 'chats', 'bank_apps',
  'kv',
];

const SIZES = { chunks: 200, publications: 200 };

console.log(`Supabase: ${BASE}${DRY ? '  (dry-run)' : ''}\n`);

for (const table of ORDER) {
  await load(table, sources[table], SIZES[table] ?? 500);
}

if (!DRY) {
  await rpc('sync_sequences');
  console.log('\nПоследовательности id синхронизированы. Контрольный подсчёт в Supabase:');
  for (const table of ORDER) {
    try { console.log(`  ${table.padEnd(16)} ${await count(table)}`); }
    catch (e) { console.log(`  ${table.padEnd(16)} ошибка: ${e.message}`); }
  }
}

console.log('\nГотово.');
