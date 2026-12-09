// Сборка одиночного кликабельного прототипа для сдачи: одна HTML-страница,
// без сервера и внешних файлов. Данные и API-шим встраиваются из demo/.
// Запуск: node scripts/build-prototype.js
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ROOT } from '../server/config.js';

const DEMO = path.join(ROOT, 'demo');
const OUT = path.join(ROOT, 'docs', 'Базис_Комплаенс_прототип_v3.html');

// demo/ — генерируемый стенд; если его нет, собираем из каталога и web/app.html.
if (!fs.existsSync(path.join(DEMO, 'index.html'))) {
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build-demo.js')], { stdio: 'inherit' });
}

let html = fs.readFileSync(path.join(DEMO, 'index.html'), 'utf8');
const boot = fs.readFileSync(path.join(DEMO, 'boot.js'), 'utf8');
const api = fs.readFileSync(path.join(DEMO, 'demo-api.js'), 'utf8');

for (const [name, code] of [['boot.js', boot], ['demo-api.js', api]]) {
  if (code.includes('</script')) throw new Error(`${name}: последовательность </script> внутри кода`);
}

// 1. Встраиваем снимок данных и клиентский API вместо внешних файлов.
const before = html.length;
html = html
  .replace('<script src="boot.js"></script>', `<script>\n${boot}\n</script>`)
  .replace('<script src="demo-api.js"></script>', `<script>\n${api}\n</script>`);
if (html.length === before) throw new Error('Не удалось встроить скрипты: изменилась разметка demo/index.html');

// 2. Внутренние переходы рабочей версии (/profile, /admin, /login) в одностраничном
//    прототипе некуда вести — показываем пояснение вместо 404.
const navShim = `<script>
(function () {
  function toast(msg) {
    var t = document.getElementById('protoToast');
    if (!t) {
      t = document.createElement('div');
      t.id = 'protoToast';
      t.style.cssText = 'position:fixed;left:50%;bottom:5.6rem;transform:translateX(-50%);background:#1c2426;color:#fff;font:500 12px/1.4 Inter,sans-serif;padding:.55rem .9rem;z-index:70;opacity:0;transition:opacity .2s;pointer-events:none;box-shadow:0 .4rem 1.4rem rgba(20,30,32,.25)';
      document.body.appendChild(t);
    }
    t.textContent = msg; t.style.opacity = '1';
    clearTimeout(t._h); t._h = setTimeout(function () { t.style.opacity = '0'; }, 2400);
  }
  window.__protoNav = function (what) { toast('Раздел «' + what + '» открывается в рабочей версии сервиса'); };
  document.addEventListener('click', function (e) {
    var a = e.target.closest('a[href]');
    if (!a) return;
    var h = a.getAttribute('href') || '';
    if (h.charAt(0) === '/' && h.charAt(1) !== '/') {
      e.preventDefault();
      window.__protoNav(a.id === 'mProf' ? 'профиль компании' : 'раздел');
    }
  }, true);
})();
</script>`;
html = html.replace('<script>\nwindow.__DEMO_BOOT', navShim + '\n<script>\nwindow.__DEMO_BOOT');
if (!html.includes('__protoNav')) throw new Error('Не удалось вставить навигационный шим');

// 3. Программные переходы на профиль тоже гасим.
html = html.replaceAll("location.href = '/profile'", "__protoNav('профиль компании')");

// 4. Пометка режима: это прототип, данные лежат в браузере.
html = html.replace(
  'ДЕМО-СТЕНД · ДАННЫЕ ХРАНЯТСЯ В БРАУЗЕРЕ',
  'ПРОТОТИП · ДАННЫЕ ХРАНЯТСЯ В БРАУЗЕРЕ',
);

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, html, 'utf8');
console.log('прототип собран:', path.relative(ROOT, OUT), (html.length / 1024).toFixed(0) + ' КБ');
