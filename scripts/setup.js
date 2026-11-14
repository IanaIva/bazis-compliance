// npm run setup — первичная подготовка: сертификаты для GigaChat, интерфейс, база НПА, классификатор.
// Повторный запуск безопасен: уже скачанные страницы и неизменённые фрагменты переиспользуются.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { cfg, ROOT } from '../server/config.js';

const step = t => console.log(`\n=== ${t} ===`);
if (!fs.existsSync(path.join(ROOT, '.env'))) { fs.copyFileSync(path.join(ROOT, '.env.example'), path.join(ROOT, '.env')); console.log('Создан файл .env — впишите в него ключ GigaChat (GIGACHAT_AUTH_KEY).'); }

step('1/4 Сертификаты НУЦ Минцифры (нужны для GigaChat)');
for (const [name, url] of [['russian_trusted_root_ca.crt', 'https://gu-st.ru/content/lending/russian_trusted_root_ca_pem.crt'], ['russian_trusted_sub_ca.crt', 'https://gu-st.ru/content/lending/russian_trusted_sub_ca_pem.crt']]) {
  const file = path.join(cfg.certDir, name);
  if (fs.existsSync(file)) { console.log('есть:', name); continue; }
  try { const r = await fetch(url, { signal: AbortSignal.timeout(30000) }); const t = await r.text(); if (!r.ok || !t.includes('BEGIN CERTIFICATE')) throw new Error('HTTP ' + r.status); fs.writeFileSync(file, t); console.log('скачан:', name); }
  catch (e) { console.log(`не удалось скачать ${name}: ${e.message}. Скачайте вручную с https://www.gosuslugi.ru/crt и положите в ${cfg.certDir}`); }
}
const run = script => execFileSync(process.execPath, [path.join(ROOT, 'scripts', script)], { stdio: 'inherit', cwd: ROOT });
step('2/4 Интерфейс'); run('build-web.js');
step('3/4 База НПА (первый раз — до 2–3 часов: источник ограничивает скорость; можно прервать и продолжить позже)'); run('ingest.js');
step('4/4 Классификатор применимости'); run('train.js');
console.log('\nГотово. Запуск: npm start');
