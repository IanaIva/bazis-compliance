// Демо-данные для ДЗ № 4: две вымышленные компании и три учётные записи.
// Создаются только через публичный API работающего сервера — так же, как это делает пользователь.
// Идемпотентен: повторный запуск не дублирует компании и приглашения.
//
//   BASE=http://127.0.0.1:3010 node scripts/dz4-seed-demo.mjs
//
// Пароль всех учётных записей — Demo12345. Данные вымышлены, реальных персональных данных нет.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../server/config.js';

const BASE = (process.env.BASE || 'http://127.0.0.1:3010').replace(/\/+$/, '');
const PASS = 'Demo12345';

const USERS = {
  owner: { email: 'owner@demo.bazis', name: 'Яна', company: 'A' },
  hr: { email: 'hr@demo.bazis', name: 'Ольга', company: 'A' },
  owner2: { email: 'owner2@demo.bazis', name: 'Сергей', company: 'B' },
};

const COMPANIES = {
  A: {
    name: 'ООО «Медок»', inn: '7724000015', ogrn: '', okved: '56.10', industry: 'catering',
    role: 'Владелец', employees: 12, area: 84, premises: 'rent',
    flags: { cash: true, pdn: true, online: true, signage: true, alcohol: true, food: true },
  },
  B: {
    name: 'ООО «Вектор»', inn: '7708000025', ogrn: '', okved: '49.41', industry: 'transport',
    role: 'Владелец', employees: 30, area: 200, premises: 'rent',
    flags: { cash: true, pdn: true, online: true, signage: true },
  },
};

const jar = new Map(); // email -> cookie header

async function req(user, method, url, body) {
  const headers = {};
  const cookie = jar.get(user);
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(BASE + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  const set = r.headers.getSetCookie?.() || [];
  if (set.length) jar.set(user, set.map(c => c.split(';')[0]).join('; '));
  const text = await r.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch { /* html */ }
  return { status: r.status, json, text };
}

async function ensureUser(key) {
  const u = USERS[key];
  const login = await req(key, 'POST', '/api/auth/login', { email: u.email, password: PASS });
  if (login.status === 200) return { created: false };
  const reg = await req(key, 'POST', '/api/auth/register', { email: u.email, password: PASS, name: u.name });
  if (reg.status === 200) return { created: true };
  throw new Error(`Не удалось создать ${u.email}: ${reg.status} ${reg.text.slice(0, 120)}`);
}

async function ensureCompany(key) {
  const code = USERS[key].company;
  const cur = await req(key, 'GET', '/api/company');
  if (cur.status === 200 && cur.json && cur.json.id) return { created: false, id: cur.json.id };
  const r = await req(key, 'PUT', '/api/company', COMPANIES[code]);
  if (r.status !== 200) throw new Error(`Профиль ${key}: ${r.status} ${r.text.slice(0, 160)}`);
  const again = await req(key, 'GET', '/api/company');
  return { created: true, id: again.json?.id };
}

async function ensureHr() {
  // hr входит в компанию A по приглашению собственника
  const team = await req('owner', 'GET', '/api/team');
  const members = (team.status === 200 && team.json?.members) || [];
  if (members.some(m => String(m.email).toLowerCase() === USERS.hr.email)) return { member: true, invited: false };

  const inv = await req('owner', 'POST', '/api/team/invites', { email: USERS.hr.email, role: 'hr' });
  if (inv.status === 200 && inv.json?.token) {
    const acc = await req('hr', 'POST', `/api/invites/${inv.json.token}/accept`);
    if (acc.status !== 200) throw new Error(`Принятие приглашения: ${acc.status} ${acc.text.slice(0, 160)}`);
    return { member: true, invited: true };
  }
  if (inv.status === 409) return { member: false, invited: false, note: 'приглашение уже выдано, но участник не активирован' };
  throw new Error(`Приглашение: ${inv.status} ${inv.text.slice(0, 160)}`);
}

const out = { base: BASE, users: {}, companies: {} };
try {
  for (const key of ['owner', 'hr', 'owner2']) out.users[key] = await ensureUser(key);
  out.companies.A = await ensureCompany('owner');
  out.companies.B = await ensureCompany('owner2');
  out.hr = await ensureHr();

  // фиксируем итог: id компаний и число требований у каждой
  for (const [key, code] of [['owner', 'A'], ['owner2', 'B']]) {
    const c = await req(key, 'GET', '/api/company');
    const b = await req(key, 'GET', '/api/bootstrap');
    out.companies[code] = { id: c.json?.id, name: c.json?.name, reqs: b.json?.counts?.all ?? null, risk: b.json?.counts?.risk ?? null };
  }
  const hrB = await req('hr', 'GET', '/api/bootstrap');
  out.companies.A_hr = { reqs: hrB.json?.counts?.all ?? null, risk: hrB.json?.counts?.risk ?? null };

  const file = path.join(ROOT, 'docs', 'dz4-demo-accounts.json');
  fs.writeFileSync(file, JSON.stringify({ base: BASE, password: PASS, users: USERS, result: out }, null, 2));
  console.log(JSON.stringify(out, null, 2));
  console.log('\nсохранено:', path.relative(ROOT, file));
} catch (e) {
  console.error('ОШИБКА:', e.message);
  process.exit(1);
}
