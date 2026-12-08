// Генератор PDF «Перечень НПА» в вёрстке админ-панели: документ | фрагм. | статус | сверен.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { q } from '../server/db.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmt = n => String(n).replace(/\B(?=(\d{3})+$)/g, ' ');

const docs = q.all(`SELECT code, short, title, chunk_count, edition_note, checked_at, source_url
  FROM documents ORDER BY short`);

const dt = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
});
const stamp = iso => iso ? dt.format(new Date(iso)).replace(',', ',') : '—';

const totalCh = docs.reduce((a, d) => a + (d.chunk_count || 0), 0);
const active = docs.filter(d => !d.edition_note).length;
const host = q.all(`SELECT CASE WHEN source_url LIKE '%garant%' THEN 'garant'
  WHEN source_url LIKE '%pravo.gov%' THEN 'pravo' ELSE 'other' END h, count(*) n FROM documents GROUP BY h`);
const H = h => host.find(x => x.h === h)?.n ?? 0;

const rows = docs.map(d => {
  const st = (d.edition_note || 'действует').toUpperCase();
  const bad = !!d.edition_note;
  const src = d.source_url
    ? `<a class="src" href="${esc(d.source_url)}">источник</a>`
    : `<span class="src muted">своя загрузка</span>`;
  return `<tr>
    <td class="doc">
      <div class="short">${esc(d.short)}</div>
      <div class="full">${esc(d.title)}</div>
      ${src}
    </td>
    <td class="num">${fmt(d.chunk_count)}</td>
    <td class="status"><span class="${bad ? 'st-bad' : 'st-ok'}">${esc(st)}</span></td>
    <td class="date">${esc(stamp(d.checked_at))}</td>
  </tr>`;
}).join('\n');

const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8">
<title>Перечень НПА в базе — Базис.Комплаенс</title>
<style>
  @page { size: A4 portrait; margin: 13mm 12mm 14mm; }
  * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  html, body { margin: 0; padding: 0; }
  body { font-family: "Segoe UI", Arial, sans-serif; color: #1f2d3d; font-size: 10px; }

  .head { border-bottom: 2px solid #1f2d3d; padding-bottom: 9px; margin-bottom: 12px; }
  .brand { font-size: 8px; letter-spacing: .14em; text-transform: uppercase; color: #5b6b7d; margin-bottom: 3px; }
  h1 { font-size: 19px; margin: 0 0 4px; letter-spacing: -.01em; }
  .sub { font-size: 9.5px; color: #5b6b7d; }
  .meta { margin-top: 7px; font-size: 8.5px; color: #3f4d5c; }
  .meta b { color: #1f2d3d; }
  .meta span { margin-right: 14px; white-space: nowrap; }

  table { width: 100%; border-collapse: collapse; }
  thead { display: table-header-group; }
  th { font-size: 7.5px; letter-spacing: .09em; text-transform: uppercase; color: #5b6b7d; font-weight: 600;
       text-align: left; padding: 0 0 5px; border-bottom: 1px solid #c3ced9; }
  th.num, th.date { text-align: right; }
  th.status { text-align: left; }
  tr { break-inside: avoid; page-break-inside: avoid; }
  tbody td { padding: 6px 0 6px; border-bottom: 1px solid #e8edf2; vertical-align: top; }
  th.num, td.num { width: 15mm; text-align: right; padding-right: 14px; }
  td.num { font-variant-numeric: tabular-nums; font-size: 9.5px; color: #1f2d3d; }
  th.status { padding-left: 2px; }
  td.status { width: 30mm; padding-left: 2px; }
  td.date { width: 30mm; text-align: right; font-variant-numeric: tabular-nums; font-size: 8.5px; color: #3f4d5c; white-space: nowrap; }

  .short { font-size: 10px; font-weight: 700; color: #1f2d3d; line-height: 1.3; }
  .full { font-size: 7.8px; color: #6b7a89; line-height: 1.35; margin-top: 1px; }
  .src { font-size: 7px; color: #2f6fb0; text-decoration: none; }
  .src.muted { color: #9aa7b4; }
  a.src::after { content: " ↗"; font-size: 6.5px; }

  .st-ok, .st-bad { display: inline-block; font-size: 7.2px; font-weight: 700; letter-spacing: .06em;
    padding: 2px 5px; border-radius: 3px; white-space: nowrap; }
  .st-ok { color: #2f6b3a; background: #eef6ef; border: 1px solid #cfe3d2; }
  .st-bad { color: #8a4b06; background: #fff7ed; border: 1px solid #f0d3ae; }

  .foot { margin-top: 12px; padding-top: 7px; border-top: 1px solid #c3ced9; font-size: 7.8px; color: #6b7a89; line-height: 1.5; }
  .foot b { color: #3f4d5c; }
</style></head><body>

<div class="head">
  <div class="brand">Базис.Комплаенс · база нормативных актов</div>
  <h1>Перечень нормативных актов в базе</h1>
  <div class="sub">Документы, по которым сервис отвечает на вопросы об обязательных требованиях к бизнесу</div>
  <div class="meta">
    <span>Актов: <b>${docs.length}</b></span>
    <span>Фрагментов: <b>${fmt(totalCh)}</b></span>
    <span>Действует: <b>${active}</b></span>
    <span>Не действует: <b>${docs.length - active}</b></span>
    <span>ГАРАНТ: <b>${H('garant')}</b></span>
    <span>pravo.gov.ru: <b>${H('pravo')}</b></span>
  </div>
</div>

<table>
  <thead>
    <tr><th>Документ</th><th class="num">Фрагм.</th><th class="status">Статус</th><th class="date">Сверен</th></tr>
  </thead>
  <tbody>
${rows}
  </tbody>
</table>

<div class="foot">
  <b>«Фрагм.»</b> — число фрагментов, на которые разбит текст акта; поиск ответа идёт именно по ним.
  <b>«Сверен»</b> — дата и время последней успешной проверки редакции (московское время).
  <b>«Не действует»</b> — акт сохраняется в базе как исторический: по нему сервис не строит рекомендации, но может показать, какой нормой он заменён.
  Всего ${docs.length} актов, ${fmt(totalCh)} фрагментов.
</div>

</body></html>`;

const out = path.join(DIR, 'npa-list.html');
fs.writeFileSync(out, html);
console.log('HTML:', out, `(${(html.length / 1024).toFixed(0)} КБ)`, '| актов:', docs.length);
