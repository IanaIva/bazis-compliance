// Сборка статического сайта для GitHub Pages: лендинг → index.html, кликабельный прототип → demo/,
// документы ДЗ № 4 → PDF с латинскими именами. Сервера на Pages нет, поэтому лендинг
// переведён на относительные ссылки и ведёт в прототип (данные хранятся в браузере).
// Запуск: node scripts/build-pages.js [папка-вывода]  (по умолчанию pages-site/)
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../server/config.js';

const OUT = path.resolve(process.argv[2] || path.join(ROOT, 'pages-site'));
const DOCS = path.join(ROOT, 'docs');
const PROTOTYPE = path.join(DOCS, 'Базис_Комплаенс_прототип_v3.html');

if (!fs.existsSync(PROTOTYPE)) {
  console.error('Нет прототипа docs/Базис_Комплаенс_прототип_v3.html — сначала выполните: node scripts/build-demo.js && node scripts/build-prototype.js');
  process.exit(1);
}

let html = fs.readFileSync(path.join(ROOT, 'web', 'landing.html'), 'utf8').replace(/\r\n/g, '\n');
const bad = [];
const sub = (from, to) => {
  if (!html.includes(from)) { bad.push(from.slice(0, 70)); return; }
  html = html.split(from).join(to);
};
const cut = (from, to, replacement) => {
  const i = html.indexOf(from), j = html.indexOf(to, i + from.length);
  if (i < 0 || j < 0) { bad.push(from.slice(0, 70)); return; }
  html = html.slice(0, i) + replacement + html.slice(j);
};

// 1. Шапка: вместо «Войти» — кнопка демо-прототипа.
sub('<a class="btn g sm" href="/demo">Прототип</a>\n      <a class="btn sm" href="/login">Войти</a>',
    '<a class="btn sm" href="demo/">Прототип</a>');
sub('<a class="brand" href="/">', '<a class="brand" href="./">');
sub('<a href="#access">Демо-доступ</a>', '<a href="#access">Демо и материалы</a>');

// 2. Первый экран: главная кнопка ведёт в демо-стенд, вторая — к отчёту.
sub(`          <a class="btn" href="/login#reg">Начать бесплатно</a>
          <a class="btn g" href="/demo">Открыть демо-прототип</a>`,
    `          <a class="btn" href="demo/">Открыть демо-прототип</a>
          <a class="btn g" href="dz4-report.pdf">Отчёт ДЗ № 4</a>`);

// 3. Блок «Для проверки»: на Pages нет входа и ролей — рассказываем про онлайн-демо и материалы.
cut('  <!-- ═══ демо-доступ ═══ -->', '  <!-- ═══ финал ═══ -->', `  <!-- ═══ демо и материалы ═══ -->
  <section class="access" id="access">
    <div class="in">
      <div>
        <div class="eyebrow">Онлайн-демо</div>
        <h2>Демо-прототип без входа и установки</h2>
        <p class="lead">Интерактивный прототип с данными демо-компании «Медок»: чек-лист, отметки шагов, ответ ИИ-юриста. Действия сохраняются в браузере. Версия со входом, ролями и базой данных запускается локально — инструкция в README.</p>
        <div class="cta">
          <a class="btn" href="demo/">Открыть демо-прототип</a>
          <a class="btn g" href="https://github.com/IanaIva/bazis-compliance#readme">Инструкция запуска</a>
        </div>
      </div>
      <div class="creds">
        <h3>Материалы ДЗ № 4</h3>
        <table>
          <thead><tr><th>Документ</th><th>Формат</th></tr></thead>
          <tbody>
            <tr><td><a class="go" href="dz4-report.pdf">Отчёт: тестирование, метрика, риски, roadmap</a></td><td>PDF</td></tr>
            <tr><td><a class="go" href="dz4-presentation.pdf">Презентация к защите</a></td><td>PDF · 12 слайдов</td></tr>
            <tr><td><a class="go" href="dz4-pitch.pdf">Питч на 10 минут</a></td><td>PDF</td></tr>
          </tbody>
        </table>
        <p>Демо-данные вымышлены. Код проекта — в репозитории на GitHub.</p>
      </div>
    </div>
  </section>

`);

// 4. Финал и подвал.
sub(`        <a class="btn" href="/login#reg">Зарегистрироваться</a>
        <a class="btn g" href="/demo">Сначала посмотреть демо</a>`,
    `        <a class="btn" href="demo/">Открыть демо-прототип</a>
        <a class="btn g" href="dz4-presentation.pdf">Презентация к защите</a>`);
sub(`    <a href="/demo">Прототип</a>
    <a href="/login">Вход</a>`,
    `    <a href="demo/">Прототип</a>
    <a href="dz4-report.pdf">Отчёт ДЗ № 4</a>
    <a href="dz4-presentation.pdf">Презентация</a>`);

// 5. На Pages нет формы входа — скрипт подстановки e-mail в /login не нужен.
const emailScript = /\n\/\/ Клик по e-mail в таблице доступа подставляет учётку в форму входа\.[\s\S]*?\n\}\);\n/;
if (!emailScript.test(html)) bad.push('скрипт подстановки e-mail');
html = html.replace(emailScript, '\n');

if (bad.length) { console.error('Не применены правки лендинга:\n - ' + bad.join('\n - ')); process.exit(1); }
if (/href="\/(?!\/)/.test(html)) { console.error('В лендинге остались ссылки от корня: ' + (html.match(/href="\/(?!\/)[^"]*"/) || [])[0]); process.exit(1); }

fs.mkdirSync(path.join(OUT, 'demo'), { recursive: true });
fs.writeFileSync(path.join(OUT, 'index.html'), html);
// Одиночный прототип: один файл, данные и API-шим внутри, переходы на /profile и /admin гасятся тостом.
fs.copyFileSync(PROTOTYPE, path.join(OUT, 'demo', 'index.html'));
// В ранней сборке стенда рядом лежали отдельные boot.js и demo-api.js — теперь они внутри index.html.
for (const old of ['boot.js', 'demo-api.js']) fs.rmSync(path.join(OUT, 'demo', old), { force: true });
fs.writeFileSync(path.join(OUT, '.nojekyll'), '');

const docs = [
  ['ДЗ4_Базис.Комплаенс_отчёт.pdf', 'dz4-report.pdf'],
  ['ДЗ4_Базис.Комплаенс_презентация.pdf', 'dz4-presentation.pdf'],
  ['Базис.Комплаенс_питч_10_мин.pdf', 'dz4-pitch.pdf'],
];
for (const [src, dst] of docs) {
  const p = path.join(DOCS, src);
  if (!fs.existsSync(p)) { console.error('Нет файла: docs/' + src); process.exit(1); }
  fs.copyFileSync(p, path.join(OUT, dst));
}
console.log('сайт собран:', OUT);
console.log('  index.html — лендинг, demo/ — прототип, PDF:', docs.map(d => d[1]).join(', '));
