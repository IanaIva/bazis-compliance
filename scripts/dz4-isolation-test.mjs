// Тест разграничения доступа по двум вымышленным компаниям (ДЗ № 4, по замечанию преподавателя к ДЗ № 3).
// Проверяет, что сотрудник одной компании не может прочитать или изменить запись другой по ID.
//
//   BASE=http://127.0.0.1:3010 node scripts/dz4-isolation-test.mjs
//
// Требует предварительно выполненных scripts/dz4-seed-demo.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../server/config.js';

const BASE = (process.env.BASE || 'http://127.0.0.1:3010').replace(/\/+$/, '');
const PASS = 'Demo12345';
const ACC = { owner: 'owner@demo.bazis', hr: 'hr@demo.bazis', owner2: 'owner2@demo.bazis' };

const jar = new Map();
async function req(who, method, url, body) {
  const headers = {};
  const c = jar.get(who); if (c) headers.Cookie = c;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(BASE + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const set = r.headers.getSetCookie?.() || [];
  if (set.length) jar.set(who, set.map(x => x.split(';')[0]).join('; '));
  const text = await r.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* ignore */ }
  return { status: r.status, json, text };
}

const login = async who => {
  const r = await req(who, 'POST', '/api/auth/login', { email: ACC[who], password: PASS });
  if (r.status !== 200) throw new Error(`Вход ${who}: ${r.status} ${r.text.slice(0, 100)}`);
};

const rows = [];
const check = (id, title, expected, got, extra = '') => {
  const ok = Array.isArray(expected) ? expected.includes(got) : got === expected;
  rows.push({ id, title, expected: String(expected), got: String(got), ok, extra });
  return ok;
};

await login('owner'); await login('hr'); await login('owner2');

// Реквизиты компаний и участников
const A = (await req('owner', 'GET', '/api/company')).json;
const B = (await req('owner2', 'GET', '/api/company')).json;
const teamA = (await req('owner', 'GET', '/api/team')).json;
const hrUser = (teamA?.members || []).find(m => m.email === ACC.hr);
if (!A?.id || !B?.id || !hrUser) throw new Error('Нет демо-данных: сначала запустите scripts/dz4-seed-demo.mjs');

// 1. Без сессии
check(1, 'Дашборд без входа', 401, (await req('anon', 'GET', '/api/bootstrap')).status);

// 2. Сотрудник А выбирает компанию B по ID
check(2, 'Сотрудник А → компания B по ID', 403, (await req('hr', 'POST', `/api/companies/${B.id}/select`, {})).status,
  `POST /api/companies/${B.id}/select`);

// 3. Собственник B выбирает компанию A по ID
check(3, 'Собственник B → компания A по ID', 403, (await req('owner2', 'POST', `/api/companies/${A.id}/select`, {})).status,
  `POST /api/companies/${A.id}/select`);

// 4. Сотрудник не видит команду (только управляющий и собственник)
check(4, 'Сотрудник А → список команды', 403, (await req('hr', 'GET', '/api/team')).status);

// 5. Сотрудник не меняет подписку
check(5, 'Сотрудник А → настройки подписки', 403, (await req('hr', 'PUT', '/api/notifications/settings', { on: false })).status);

// 6. Сотрудник не назначает ответственных
check(6, 'Сотрудник А → назначение ответственного', 403, (await req('hr', 'PATCH', '/api/requirements/fire-instr/assignee', { role: 'hr' })).status);

// 7. Собственник B не может удалить участника компании A по user_id
check(7, 'Собственник B → удалить участника A по ID', 404, (await req('owner2', 'DELETE', `/api/team/members/${hrUser.user_id}`, {})).status,
  `DELETE /api/team/members/${hrUser.user_id}`);

// 8. Собственник B не может сменить роль участника компании A
check(8, 'Собственник B → сменить роль участника A', 404, (await req('owner2', 'PATCH', `/api/team/members/${hrUser.user_id}`, { role: 'lawyer' })).status);

// 9. Требование, применимое только к A, недоступно из B
const bCodes = new Set(((await req('owner2', 'GET', '/api/bootstrap')).json?.reqs || []).map(r => r.code));
const aOnly = ((await req('owner', 'GET', '/api/bootstrap')).json?.reqs || []).find(r => !bCodes.has(r.code));
check(9, 'Собственник B → шаг требования A', 404,
  aOnly ? (await req('owner2', 'POST', `/api/requirements/${aOnly.code}/steps`, { j: 0, v: true })).status : -1,
  aOnly ? `код ${aOnly.code} есть только у A` : 'код не найден');

// 10. Внутри компании: сотрудник не может отметить шаг требования, назначенного другому
const ownerReqs = ((await req('owner', 'GET', '/api/bootstrap')).json?.reqs || []);
const foreign = ownerReqs.find(r => (r.assigneeRole || '') !== 'hr');
const foreignRes = foreign ? (await req('hr', 'POST', `/api/requirements/${foreign.code}/steps`, { j: 0, v: true })).status : -1;
check(10, 'Сотрудник А → шаг чужого требования', foreign && [403, 404], foreignRes,
  foreign ? `код ${foreign.code} назначен роли «${foreign.assigneeRole}»` : 'чужого требования нет');

// 11. Сотрудник получает только свои требования
const hrBoot = (await req('hr', 'GET', '/api/bootstrap')).json;
const allMine = (hrBoot?.reqs || []).every(r => r.mine);
check(11, 'Сотрудник А → в выдаче только его требования', 'true', String(allMine), `требований: ${hrBoot?.reqs?.length ?? 0}`);

// 12. Собственник B видит свою компанию, а не A
check(12, 'Собственник B → профиль компании', B.id, (await req('owner2', 'GET', '/api/company')).json?.id);

const passed = rows.filter(r => r.ok).length;
const out = {
  base: BASE, at: new Date().toISOString(),
  companies: { A: { id: A.id, name: A.name }, B: { id: B.id, name: B.name } },
  total: rows.length, passed, failed: rows.length - passed, rows,
};
fs.mkdirSync(path.join(ROOT, 'docs'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'docs', 'dz4-isolation-report.json'), JSON.stringify(out, null, 2));

const pad = (s, n) => String(s).padEnd(n);
console.log(pad('№', 3) + pad('Проверка', 46) + pad('Ожид.', 8) + pad('Факт', 8) + 'Статус');
for (const r of rows) console.log(pad(r.id, 3) + pad(r.title.slice(0, 44), 46) + pad(r.expected, 8) + pad(r.got, 8) + (r.ok ? 'ПРОЙДЕН' : 'ПРОВАЛ'));
console.log(`\nИтог: ${passed} из ${rows.length}`);
process.exit(passed === rows.length ? 0 : 1);
