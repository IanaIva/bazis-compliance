// Клиент Supabase (PostgREST) на голом fetch — без внешних зависимостей.
// Ключ серверный (secret / service_role): он обходит RLS, в браузер его отдавать нельзя.
import { cfg } from './config.js';

const BASE = cfg.supabase.url;
const KEY = cfg.supabase.key;

export const enabled = () => !!(BASE && KEY);
export const url = BASE;

const H = extra => ({ apikey: KEY, Authorization: `Bearer ${KEY}`, ...extra });

async function call(path, { method = 'GET', body, prefer, headers } = {}) {
  if (!enabled()) throw new Error('Supabase не настроен: нужны SUPABASE_URL и SUPABASE_SECRET_KEY в .env');
  const res = await fetch(`${BASE}/rest/v1/${path}`, {
    method,
    headers: H({
      'Content-Type': 'application/json',
      ...(prefer ? { Prefer: prefer } : {}),
      ...headers,
    }),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 300);
    throw new Error(`Supabase ${method} ${path.split('?')[0]} → ${res.status}: ${detail}`);
  }
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

// select('documents?select=id,code&order=id') → массив строк
export const select = path => call(path);
export const one = async path => (await call(path))?.[0] ?? null;

export const insert = (table, rows, { prefer = 'return=representation' } = {}) =>
  call(table, { method: 'POST', body: Array.isArray(rows) ? rows : [rows], prefer });

export const update = (table, filter, patch) =>
  call(`${table}?${filter}`, { method: 'PATCH', body: patch, prefer: 'return=minimal' });

export const remove = (table, filter) =>
  call(`${table}?${filter}`, { method: 'DELETE', prefer: 'return=minimal' });

// вызов серверной функции (match_chunks, search_chunks, sync_sequences)
export const rpc = (fn, args = {}) => call(`rpc/${fn}`, { method: 'POST', body: args });

// точное число строк без выгрузки данных
export async function count(table, filter = '') {
  const res = await fetch(`${BASE}/rest/v1/${table}?select=*${filter ? '&' + filter : ''}`, {
    method: 'HEAD',
    headers: H({ Prefer: 'count=exact', Range: '0-0' }),
  });
  const range = res.headers.get('content-range') || '';
  const n = Number(range.split('/')[1]);
  return Number.isFinite(n) ? n : 0;
}

// эмбеддинг → текст pgvector: [0.012345,-0.004321,…]
export const vecText = a => '[' + Array.from(a, x => Math.round(x * 1e6) / 1e6).join(',') + ']';
// ответ PostgREST приходит строкой '[0.1,0.2]'
export const parseVec = v => {
  if (!v) return null;
  if (typeof v !== 'string') return Float32Array.from(v);
  try { return Float32Array.from(JSON.parse(v)); } catch { return null; }
};
