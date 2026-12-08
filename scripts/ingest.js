// npm run ingest [-- --only koap,tk] [--fresh] [--inbox-only]
import { ingestSources, ingestInbox } from '../server/ingest.js';
import { stats } from '../server/search.js';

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
const s = await stats();
console.log(`\nГотово за ${Math.round((Date.now() - t0) / 1000)} с: документов ${s.docs}, фрагментов ${s.chunks}`);
process.exit(0);
