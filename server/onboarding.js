// Онбординг: состояние прохождения настройки и шаги.
// У собственника состояние хранится в companies.onboarding, у специалиста — в company_members.onboarding.
import * as sb from './supabase.js';

export const OWNER_STEPS = [
  { id: 'company', title: 'Компания и ИНН', hint: 'название, реквизиты — подтянем из ЕГРЮЛ', href: '/profile?step=company' },
  { id: 'activity', title: 'Отрасль и ОКВЭД', hint: 'от этого зависит перечень требований', href: '/profile?step=activity' },
  { id: 'place', title: 'Персонал и помещение', hint: 'число сотрудников, площадь, аренда', href: '/profile?step=place' },
  { id: 'flags', title: 'Особенности бизнеса', hint: 'только вопросы для вашей отрасли', href: '/profile?step=flags' },
  { id: 'team', title: 'Команда', hint: 'пригласите бухгалтера, HR или ответственного за безопасность', href: '/#team', optional: true },
];

export const MEMBER_STEPS = [
  { id: 'welcome', title: 'Знакомство', hint: 'кто пригласил и зачем', href: '/' },
  { id: 'role', title: 'Ваша роль', hint: 'проверьте, какие требования вам назначены', href: '/' },
  { id: 'tasks', title: 'Мои задачи', hint: 'откройте свой список требований', href: '/' },
];

const DEFAULTS = { v: 1, status: 'pending', step: 0, done: [], skipped: [], tour: { step: 0, done: false } };

export const normalize = raw => {
  const s = raw && typeof raw === 'object' ? raw : {};
  return { ...DEFAULTS, ...s, done: Array.isArray(s.done) ? s.done : [], skipped: Array.isArray(s.skipped) ? s.skipped : [], tour: { step: 0, done: false, ...(s.tour && typeof s.tour === 'object' ? s.tour : {}) } };
};

const stepsFor = role => role === 'owner' ? OWNER_STEPS : MEMBER_STEPS;

// Шаги, которые уже закрыты данными профиля: пользователю не нужно отмечать их вручную.
export const autoDone = c => ({
  company: !!(c?.name && (c?.inn || c?.ogrn)),
  activity: !!(c?.industry && c?.okved),
  place: !!c?.premises,
  flags: !!c && Object.keys(c?.flags || {}).length > 0,
});

export function doneSet(st, role, company) {
  const set = new Set(st.done);
  if (role === 'owner') for (const [k, v] of Object.entries(autoDone(company))) if (v) set.add(k);
  return set;
}

export function view(raw, role = 'owner', company = null) {
  const st = normalize(raw), steps = stepsFor(role);
  const done = doneSet(st, role, company), skipped = new Set(st.skipped);
  const finished = steps.filter(s => done.has(s.id) || (s.optional && skipped.has(s.id))).length;
  return {
    ...st,
    role,
    steps: steps.map(s => ({ ...s, done: done.has(s.id), skipped: skipped.has(s.id) })),
    percent: Math.round(finished / steps.length * 100),
    visible: st.status !== 'done' && st.status !== 'dismissed',
  };
}

// Текущий шаг — первый незакрытый и не пропущенный.
function nextStep(st, role, company) {
  const steps = stepsFor(role), done = doneSet(st, role, company), skipped = new Set(st.skipped);
  const i = steps.findIndex(s => !done.has(s.id) && !(s.optional && skipped.has(s.id)));
  return i < 0 ? steps.length : i;
}

// Действия: next (шаг пройден), skip (необязательный шаг пропущен), dismiss, resume, complete, goto.
export function apply(raw, body = {}, role = 'owner', company = null) {
  const st = normalize(raw), action = String(body.action || 'next'), steps = stepsFor(role);
  const i = Math.max(0, Math.min(steps.length - 1, Number.isInteger(+body.step) ? +body.step : st.step || 0));
  const cur = steps[i]?.id;
  const add = (list, id) => [...new Set([...list, id])];
  // экскурсия по разделам: отдельное состояние, от шагов профиля не зависит
  if (action === 'tour') return { ...st, tour: { step: Math.max(0, Math.min(30, Math.round(+body.step || 0))), done: false }, updatedAt: new Date().toISOString() };
  if (action === 'tour-done' || action === 'tour-skip') return { ...st, tour: { step: st.tour.step, done: true }, updatedAt: new Date().toISOString() };
  if (action === 'tour-reset') return { ...st, tour: { step: 0, done: false }, updatedAt: new Date().toISOString() };
  if (action === 'dismiss') return { ...st, status: 'dismissed', updatedAt: new Date().toISOString() };
  if (action === 'resume') return { ...st, status: 'pending', updatedAt: new Date().toISOString() };
  if (action === 'complete') return { ...st, status: 'done', done: steps.map(s => s.id), updatedAt: new Date().toISOString() };
  if (action === 'skip' && cur) {
    const skipped = add(st.skipped, cur), done = st.done.filter(x => x !== cur);
    const next = { ...st, skipped, done, step: 0, status: 'pending', updatedAt: new Date().toISOString() };
    next.step = nextStep(next, role, company);
    if (next.step >= steps.length) next.status = 'done';
    return next;
  }
  if (action === 'goto') return { ...st, step: i, status: st.status === 'done' ? 'pending' : st.status, updatedAt: new Date().toISOString() };
  // action === 'next' — текущий шаг закрыт
  const done = cur ? add(st.done, cur) : st.done;
  const next = { ...st, done, step: 0, status: 'pending', updatedAt: new Date().toISOString() };
  next.step = nextStep(next, role, company);
  if (next.step >= steps.length) next.status = 'done';
  return next;
}

export async function load(company, memberRole, userId) {
  if (memberRole === 'owner') return normalize(company?.onboarding);
  const m = await sb.one(`company_members?select=onboarding&company_id=eq.${Number(company.id)}&user_id=eq.${Number(userId)}`);
  return normalize(m?.onboarding);
}

export async function save(company, memberRole, userId, state) {
  if (memberRole === 'owner') {
    await sb.update('companies', `id=eq.${Number(company.id)}`, { onboarding: state });
  } else {
    await sb.update('company_members', `company_id=eq.${Number(company.id)}&user_id=eq.${Number(userId)}`, { onboarding: state, updated_at: new Date().toISOString() });
  }
  return state;
}
