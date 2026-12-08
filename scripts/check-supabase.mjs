#!/usr/bin/env node
// Диагностика: проверяет, что поиск по базе НПА работает через Supabase (pgvector + tsvector).
//   node scripts/check-supabase.mjs
import { stats, search, allDocs, chunksByRef } from '../server/search.js';

const t0 = Date.now();
const s = await stats();
console.log(`Supabase · актов ${s.docs}, фрагментов ${s.chunks}`);

const docs = await allDocs();
console.log(`акты в кэше: ${docs.length} · первые: ${docs.slice(0, 5).map(d => d.code).join(', ')}`);

const q = process.argv[2] || 'нужно ли согласие клиента на обработку персональных данных';
const t1 = Date.now();
const hits = await search(q, { k: 5 });
console.log(`\nзапрос: «${q}»\nнайдено ${hits.length} за ${Date.now() - t1} мс · maxCos ${(hits.maxCos ?? 0).toFixed(3)}`);
for (const h of hits) console.log(`  [${h.cos?.toFixed(3)}] ${h.doc?.short ?? '?'} · ${h.ref || '—'} — ${(h.text || '').replace(/\s+/g, ' ').slice(0, 90)}`);

const sample = hits[0];
if (sample?.ref) {
  const t2 = Date.now();
  const byRef = await chunksByRef(sample.doc.code, sample.ref, 2);
  console.log(`\nchunksByRef(${sample.doc.code}, «${sample.ref}») → ${byRef.length} за ${Date.now() - t2} мс`);
}

console.log(`\nвсего ${((Date.now() - t0) / 1000).toFixed(1)} с`);
