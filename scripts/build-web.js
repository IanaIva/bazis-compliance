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
const out = path.join(ROOT, 'web', 'app.html');
// web/app.html развивался дальше патча (онбординг, команда, фильтры, детали макета),
// и сборка из мокапа вернула бы его назад. Перезаписываем только с явным --force.
if (fs.existsSync(out) && !process.argv.includes('--force')) {
  const cur = fs.readFileSync(out, 'utf8').replace(/\r\n/g, '\n');
  if (cur !== html) {
    const curL = cur.split('\n'), newL = html.split('\n');
    let diff = 0;
    for (let i = 0; i < Math.max(curL.length, newL.length); i++) if (curL[i] !== newL[i]) diff++;
    console.error(`web/app.html отличается от сборки из мокапа (${diff} строк): в нём есть правки, которых нет в web-patch.txt.`);
    console.error('Перезапись отменит их. Если это действительно нужно — запустите: node scripts/build-web.js --force');
    process.exit(2);
  }
}
fs.mkdirSync(path.join(ROOT, 'web'), { recursive: true });
fs.writeFileSync(out, html);
console.log(`web/app.html собран, правок: ${ok}`);
