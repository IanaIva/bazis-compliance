// npm run ingest [-- --only koap,tk] [--fresh] [--inbox-only]
import { ingestSources, ingestInbox } from '../server/ingest.js';
import { q } from '../server/db.js';

const args = process.argv.slice(2);
const onlyI = args.indexOf('--only');
const only = onlyI >= 0 ? args[onlyI + 1].split(',') : null;
const t0 = Date.now();
if (!args.includes('--inbox-only')) {
  const res = await ingestSources({ only, maxAgeH: args.includes('--fresh') ? 0 : 24 * 7 });
  const bad = res.filter(r => r.error);
  if (bad.length) console.log('\nНе загружены:', bad.map(b => `${b.code} (${b.error})`).join('; '));
}
await ingestInbox();
const s = q.get('SELECT count(*) d, (SELECT count(*) FROM chunks) c FROM documents');
console.log(`\nГотово за ${Math.round((Date.now() - t0) / 1000)} с: документов ${s.d}, фрагментов ${s.c}`);
process.exit(0);
