// Тесты новых подсистем: реквизиты, вопросы по отраслям, онбординг, фильтры и роли.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateInn, validateOgrn } from '../server/org.js';
import { FLAGS, INDUSTRIES, GROUPS, assigneeRole, byCode } from '../server/catalog.js';
import { applyFilters, counts, inPeriod, applyAssignee } from '../server/service.js';
import { apply, doneSet, view } from '../server/onboarding.js';
import { isRole, canManage } from '../server/team.js';

test('ИНН: контрольные суммы организаций и ИП', () => {
  assert.equal(validateInn('7707083893').ok, true);
  assert.equal(validateInn('500100732259').ok, true);
  assert.equal(validateInn('7707083894').ok, false);
  assert.equal(validateInn('12345').ok, false);
  assert.equal(validateInn('77 0708 3893').inn, '7707083893');
});

test('ОГРН и ОГРНИП: контрольные разряды', () => {
  assert.equal(validateOgrn('1027700132195').ok, true);
  assert.equal(validateOgrn('1027700132196').ok, false);
  assert.equal(validateOgrn('304500116000157').ok, true);
  assert.equal(validateOgrn('304500116000158').ok, false);
  assert.equal(validateOgrn('123').ok, false);
});

test('вопросы зависят от отрасли', () => {
  const ask = id => FLAGS.find(f => f.id === id).ask;
  assert.ok(ask('alcohol').includes('catering'));
  assert.ok(!ask('alcohol').includes('office'));
  assert.ok(ask('medical').includes('beauty'));
  assert.ok(!ask('medical').includes('catering'));
  assert.equal(ask('cash'), undefined, 'вопрос задаётся всем отраслям');
  assert.ok(INDUSTRIES.every(i => i.okved));
});

test('роли ведомств и требования', () => {
  assert.equal(GROUPS.find(g => g.id === 0).role, 'safety');
  assert.equal(GROUPS.find(g => g.id === 3).role, 'hr');
  assert.equal(GROUPS.find(g => g.id === 4).role, 'accountant');
  assert.equal(assigneeRole(byCode.get('fire-ext')), 'safety');
  assert.ok(isRole('hr') && isRole('lawyer') && !isRole('owner2'));
  assert.ok(canManage('owner') && canManage('manager') && !canManage('hr'));
});

test('онбординг: шаги закрываются данными профиля', () => {
  const company = { name: 'ООО «Ромашка»', inn: '7707083893', industry: 'catering', okved: '56.10', premises: 'rent', flags: { cash: true } };
  const done = doneSet({ done: [], skipped: [] }, 'owner', company);
  for (const id of ['company', 'activity', 'place', 'flags']) assert.ok(done.has(id), id);
  const v = view({ status: 'pending', step: 0, done: [], skipped: [] }, 'owner', company);
  assert.equal(v.percent, 80);
  const skipped = apply({ status: 'pending', step: 0, done: [], skipped: [] }, { action: 'skip', step: 4 }, 'owner', company);
  assert.equal(skipped.status, 'done');
});

test('фильтры: период, мои задачи, риски', () => {
  const today = new Date().toISOString().slice(0, 10), y = today.slice(0, 4);
  const items = [
    { code: 'a', g: 0, mine: true, doneAll: false, status: 'risk', sev: 'risk', per: 'yearly', nextDue: y + '-03-01', overdue: false, law: 'ППР', s: 'Огнетушители', t: 'Огнетушители', assigneeRole: 'safety' },
    { code: 'b', g: 3, mine: false, doneAll: true, status: 'done', sev: 'rec', per: 'ongoing', nextDue: null, overdue: false, law: 'ТК', s: 'Табель', t: 'Табель', assigneeRole: 'hr' },
    { code: 'c', g: 4, mine: true, doneAll: false, status: 'open', sev: 'rec', per: 'ongoing', nextDue: null, overdue: true, law: 'НК', s: 'Отчёт', t: 'Отчёт', assigneeRole: 'accountant' },
  ];
  assert.equal(applyFilters(items, { scope: 'mine' }).length, 2);
  assert.equal(applyFilters(items, { status: 'risk' }).length, 1);
  assert.equal(applyFilters(items, { status: 'done' }).length, 1);
  assert.equal(applyFilters(items, { role: 'hr' }).length, 1);
  assert.equal(applyFilters(items, { period: 'year' }).length, 2, 'риск со сроком в этом году + просрочка');
  assert.equal(inPeriod(items[0], 'year'), true);
  const c = counts(items);
  assert.deepEqual([c.all, c.mine, c.risk, c.done, c.overdue], [3, 2, 1, 1, 1]);
});

test('назначение: роль возвращается к авто при сбросе', () => {
  assert.equal(applyAssignee('fire-ext', null), 'safety');
  assert.equal(applyAssignee('fire-ext', 'accountant'), 'accountant');
});
