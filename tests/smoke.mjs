// Сквозная проверка работающего сервера: node tests/smoke.mjs [http://localhost:3000]
const BASE = process.argv[2] || 'http://localhost:3000';
let cookie = '';
const call = async (method, url, body) => {
  const r = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', cookie }, body: body ? JSON.stringify(body) : undefined, redirect: 'manual' });
  const sc = r.headers.getSetCookie?.().find(c => c.startsWith('bz_sid=')); if (sc) cookie = sc.split(';')[0];
  const j = await r.json().catch(() => ({})); return { status: r.status, j };
};
const ok = (cond, msg) => { console.log((cond ? '✓ ' : '✗ ') + msg); if (!cond) process.exitCode = 1; };
const email = `smoke${Date.now()}@example.com`;

let r = await call('GET', '/api/bootstrap'); ok(r.status === 401, 'без входа данные недоступны');
r = await call('POST', '/api/auth/register', { email, password: 'short' }); ok(r.status === 400, 'короткий пароль отклонён');
r = await call('POST', '/api/auth/register', { email, password: 'correct horse', name: 'Тест' }); ok(r.status === 200, 'регистрация');
r = await call('GET', '/api/bootstrap'); ok(r.status === 409, 'без профиля — требуется анкета');

const profiles = {
  'кафе': { name: 'ООО «Зерно»', inn: '7700000418', okved: '56.10', industry: 'catering', employees: 12, area: 84, premises: 'rent', flags: { cash: true, pdn: true, online: true, signage: true, music: true } },
  'IT-офис': { name: 'ООО «Код»', okved: '62.01', industry: 'office', employees: 6, area: 40, premises: 'rent', flags: { online: true } },
  'салон': { name: 'ИП Петрова', okved: '96.02', industry: 'beauty', employees: 4, area: 60, premises: 'rent', flags: { cash: true, pdn: true, signage: true, medical: true } },
  'фрилансер': { name: 'ИП Сидоров', industry: 'office', employees: 0, premises: 'none', flags: {} },
};
const sets = {};
for (const [k, p] of Object.entries(profiles)) {
  r = await call('PUT', '/api/company', p); ok(r.status === 200, `профиль «${k}» сохранён, применимо: ${r.j.applicable}`);
  const b = (await call('GET', '/api/bootstrap')).j; sets[k] = new Set(b.reqs.map(x => x.code));
  console.log('    по группам:', b.groups.map((g, i) => `${g.ab} ${b.reqs.filter(x => x.g === i).length}`).join(' · '), '| порог', b.stats.threshold, '| ниже порога у модели:', b.reqs.filter(x => x.lowConf).length);
}
ok(sets['кафе'].has('san-hyg-journal') && !sets['IT-офис'].has('san-hyg-journal'), 'гигиенический журнал — только общепиту');
ok(sets['салон'].has('san-med-license') && !sets['кафе'].has('san-med-license'), 'медлицензия — только салону с медуслугами');
ok(!sets['IT-офис'].has('kkt-reg') && sets['кафе'].has('kkt-reg'), 'касса — только тем, кто принимает оплату от физлиц');
ok(sets['фрилансер'].size >= 1 && sets['фрилансер'].size < sets['IT-офис'].size, 'у фрилансера перечень минимальный');

r = await call('PUT', '/api/company', profiles['кафе']);
r = await call('POST', '/api/requirements/fire-ext/steps', { j: 0, v: true }); ok(r.status === 200 && r.j.done[0] === true, 'шаг чек-листа сохранён');
let b = (await call('GET', '/api/bootstrap')).j; ok(b.reqs.find(x => x.code === 'fire-ext').done[0] === true, 'шаг виден после перезагрузки');
r = await call('POST', '/api/requirements/neg-1/steps', { j: 0, v: true }); ok(r.status === 400, 'нельзя отметить чужое требование');

for (const question of ['Какой штраф, если в кафе нет огнетушителей?', 'Нужно ли уведомлять Роскомнадзор об обработке персональных данных?', 'Как часто проводить специальную оценку условий труда?']) {
  r = await call('POST', '/api/ask', { q: question });
  ok(r.status === 200 && r.j.citations?.length > 0, `вопрос: «${question}» → ${r.j.mode}, ${r.j.ms} мс, привязка: ${r.j.req}`);
  console.log('    ' + r.j.route + '\n    ' + (r.j.answer || '').slice(0, 300).replace(/\n/g, ' ') + '\n    источники: ' + (r.j.citations || []).map(c => c.label).join(' | '));
}
r = await call('PUT', '/api/notifications/settings', { on: true, kinds: { law: true, due: true, newreq: true }, ch: { app: true, email: false }, freq: 'now' }); ok(r.status === 200 && r.j.ntf.on, 'подписка на уведомления');
r = await call('POST', '/api/bank/apply', { codes: ['fire-ext', 'lab-sout'], product: 'card', insurance: true }); ok(r.status === 200 && r.j.total > 0, `заявка на финансирование ${r.j.number} на ${r.j.total} ₽`);
r = await call('GET', '/api/admin/status'); console.log('  админ-статус:', r.status, r.status === 200 ? `(${r.j.stats.docs} актов, GigaChat: ${r.j.gigachat.ok ? 'ok' : r.j.gigachat.reason})` : '(не администратор)');
