// Проверка реестра: находится ли каждый акт в ИПС «Законодательство России» и под каким названием.
// node scripts/sources-check.js [--fresh] [код ...]  — результат запоминается и используется при загрузке (npm run ingest).
import { SOURCES } from '../server/sources.js';
import { resolve } from '../server/ips.js';
import { kv } from '../server/db.js';

const args = process.argv.slice(2), fresh = args.includes('--fresh'), only = args.filter(a => !a.startsWith('--'));
let ok = 0, lost = 0, bad = [];
for (const s of SOURCES) {
  if (only.length && !only.includes(s.code)) continue;
  let r = fresh ? null : kv.get('ips:' + s.code);
  if (!r) { try { r = await resolve(s.ips); } catch (e) { console.log(`! ${s.code}: ${e.message}`); } if (r) kv.set('ips:' + s.code, { nd: r.nd, bpas: r.bpas, title: r.title, status: r.status }); }
  if (!r) { bad.push(s.code); console.log(`✗ ${s.code.padEnd(10)} НЕ НАЙДЕН${s.g || s.find ? ' (будет взят из запасного источника)' : ''} — ${s.short}`); continue; }
  ok++; if (/Утратил/.test(r.status)) lost++;
  console.log(`${/Утратил/.test(r.status) ? '!' : '✓'} ${s.code.padEnd(10)} ${r.status.replace('Действует ', '').padEnd(14)} ${r.title.slice(0, 150)}`);
}
console.log(`\nНайдено ${ok}, утратили силу ${lost}, не найдено ${bad.length}${bad.length ? ': ' + bad.join(', ') : ''}`);
process.exit(0);
