// Реквизиты организации: проверка ИНН/ОГРН по контрольным суммам и запрос в DaData.
// Ключ DaData не хранится в клиенте: запросы идут с сервера, ответы кэшируются в таблице kv.
import { cfg } from './config.js';
import * as kv from './kv.js';

const digits = s => String(s ?? '').replace(/\D/g, '');
const DAY = 864e5;

// ---------- контрольные суммы ----------
// ИНН: 10 цифр — организация, 12 — ИП; контрольный разряд = сумма(цифра × вес) % 11 % 10.
const ctrl = (s, w) => s.slice(0, w.length).split('').reduce((a, d, i) => a + (+d) * w[i], 0) % 11 % 10;

export function validateInn(v) {
  const s = digits(v);
  if (s.length === 10) return ctrl(s, [2, 4, 10, 3, 5, 9, 4, 6, 8]) === +s[9]
    ? { ok: true, inn: s, kind: 'ul' } : { ok: false, reason: 'Контрольная сумма ИНН не сходится' };
  if (s.length === 12) return ctrl(s, [7, 2, 4, 10, 3, 5, 9, 4, 6, 8]) === +s[10] && ctrl(s, [3, 7, 2, 4, 10, 3, 5, 9, 4, 6, 8]) === +s[11]
    ? { ok: true, inn: s, kind: 'ip' } : { ok: false, reason: 'Контрольная сумма ИНН не сходится' };
  return { ok: false, reason: 'ИНН — 10 или 12 цифр' };
}

export function validateOgrn(v) {
  const s = digits(v);
  if (s.length === 13) return BigInt(s.slice(0, 12)) % 11n % 10n === BigInt(s[12])
    ? { ok: true, ogrn: s } : { ok: false, reason: 'Контрольная сумма ОГРН не сходится' };
  if (s.length === 15) return BigInt(s.slice(0, 14)) % 13n % 10n === BigInt(s[14])
    ? { ok: true, ogrn: s } : { ok: false, reason: 'Контрольная сумма ОГРН не сходится' };
  return { ok: false, reason: 'ОГРН — 13 или 15 цифр' };
}

// ---------- DaData ----------
export const enabled = () => !!cfg.dadataToken;
const key = inn => 'dadata:inn:' + inn;
const dayKey = () => 'dadata.calls:' + new Date().toISOString().slice(0, 10);

export async function callsLeft() {
  const n = +(await kv.get(dayKey(), 0)) || 0;
  return Math.max(0, cfg.dadataDailyLimit - n);
}
async function bumpDay() { const k = dayKey(); await kv.set(k, (+(await kv.get(k, 0)) || 0) + 1); }

const mapParty = s => {
  const d = s.data || {}, st = d.state || {};
  const extra = [...new Set((d.okveds || []).filter(o => o?.code && !o.main).map(o => o.code))];
  return {
    inn: d.inn || '', kpp: d.kpp || '', ogrn: d.ogrn || '',
    name: d.name?.short || s.value || '', fullName: d.name?.full || '',
    legalForm: d.opf?.short || '', registeredAt: String(st.registration_date || '').slice(0, 10),
    status: st.status || '', okved: d.okved || '', okvedExtra: extra,
    address: d.address?.value || '', employees: d.employee_count ?? null,
    management: d.management?.name || '', branchType: d.branch_type || 'MAIN',
  };
};

async function request(inn) {
  const res = await fetch('https://suggestions.dadata.ru/suggestions/api/4_1/rs/findById/party', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: 'Token ' + cfg.dadataToken },
    body: JSON.stringify({ query: inn, count: 10 }),
    signal: AbortSignal.timeout(10000),
  });
  if (res.status === 401 || res.status === 403) return { error: 'Ключ DaData не принят', status: 502 };
  if (res.status === 429) return { error: 'DaData ограничил частоту запросов, повторите позже', status: 429 };
  if (!res.ok) return { error: `DaData ответил ${res.status}`, status: 502 };
  return { json: await res.json().catch(() => ({})) };
}

// Ищет организацию по ИНН. Возвращает {items, main} либо {error, status}.
export async function lookupByInn(raw, { fresh = false } = {}) {
  const v = validateInn(raw);
  if (!v.ok) return { error: v.reason, status: 400 };
  const inn = v.inn;
  if (!enabled()) return { error: 'Автозаполнение по ИНН не подключено (нужен DADATA_TOKEN)', status: 501 };

  if (!fresh) {
    const c = await kv.get(key(inn));
    if (c && typeof c === 'object' && Date.now() - (c.at || 0) < (c.notFound ? 36e5 : cfg.dadataTtlDays * DAY)) {
      return c.notFound ? { error: 'Организация с таким ИНН не найдена', status: 404, cached: true } : { items: c.items, cached: true };
    }
  }
  if ((await callsLeft()) <= 0) return { error: 'Дневной лимит запросов к DaData исчерпан — заполните профиль вручную', status: 429 };

  await bumpDay();
  let r = await request(inn);
  if (r.error && r.status === 502) r = await request(inn); // один повтор на сетевой сбой
  if (r.error) return r;

  const items = (r.json.suggestions || []).filter(s => s?.data?.inn === inn).map(mapParty);
  if (!items.length) {
    await kv.set(key(inn), { at: Date.now(), notFound: true });
    return { error: 'Организация с таким ИНН не найдена', status: 404 };
  }
  await kv.set(key(inn), { at: Date.now(), items });
  return { items, main: items.find(x => x.branchType === 'MAIN') || items[0] };
}

export async function forget(inn) { await kv.set(key(digits(inn)), null); }

// Отрасли, к которым могут относиться ОКВЭД организации (основной и дополнительные).
export function okvedList(party) {
  const codes = [party.okved, ...(party.okvedExtra || [])].filter(Boolean);
  return [...new Set(codes)];
}
