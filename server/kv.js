// Ключ-значение в Supabase (таблица kv) с кэшем в памяти процесса.
// Заменил синхронный kv из db.js: мониторинг и ingest теперь ходят в облако.
import * as sb from './supabase.js';

const cache = new Map();
const enc = encodeURIComponent;

export async function get(k, def = null) {
  if (cache.has(k)) return cache.get(k);
  const row = await sb.one(`kv?select=v&k=eq.${enc(k)}`);
  const v = row ? row.v : def;
  cache.set(k, v);
  return v;
}

export async function set(k, v) {
  cache.set(k, v);
  await sb.insert('kv', { k, v: v === undefined ? null : v }, { prefer: 'resolution=merge-duplicates,return=minimal' });
}

export function forget(k) { cache.delete(k); }
export function clear() { cache.clear(); }
