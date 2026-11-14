// Собирает web/app.html из исходного макета bazis-compliance.html, применяя правки из web-patch.txt:
// зашитые демо-данные заменяются данными API. Запуск: node scripts/build-web.js
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../server/config.js';

let html = fs.readFileSync(path.join(ROOT, 'bazis-compliance.html'), 'utf8').replace(/\r\n/g, '\n');
const patch = fs.readFileSync(path.join(ROOT, 'scripts', 'web-patch.txt'), 'utf8').replace(/\r\n/g, '\n');
let ok = 0; const bad = [];
for (const block of patch.split(/^@@@/m).slice(1)) {
  const nl = block.indexOf('\n'), mode = block.slice(0, nl).trim(), body = block.slice(nl + 1);
  const sep = body.indexOf('\n===\n'), sepEnd = body.endsWith('\n===\n') || sep >= 0;
  if (!sepEnd) { bad.push('нет разделителя: ' + body.slice(0, 50)); continue; }
  const oldS = body.slice(0, sep), newS = body.slice(sep + 5).replace(/\n$/, '');
  if (mode === 'range') {
    const [a, b] = oldS.split('\n'), i = html.indexOf(a), j = i < 0 ? -1 : html.indexOf(b, i + a.length);
    if (i < 0 || j < 0 || html.indexOf(a, i + 1) >= 0 && html.indexOf(a, i + 1) < j) { bad.push('range: ' + a.slice(0, 60)); continue; }
    html = html.slice(0, i) + newS + (newS ? '\n' : '') + html.slice(j); ok++;
  } else {
    const n = html.split(oldS).length - 1;
    if (n === 0 || (n > 1 && mode !== 'all')) { bad.push(`${n} совпадений: ${oldS.slice(0, 70)}`); continue; }
    html = html.split(oldS).join(newS); ok++;
  }
}
if (bad.length) { console.error('Не применены правки:\n - ' + bad.join('\n - ')); process.exit(1); }
fs.mkdirSync(path.join(ROOT, 'web'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'web', 'app.html'), html);
console.log(`web/app.html собран, правок: ${ok}`);
