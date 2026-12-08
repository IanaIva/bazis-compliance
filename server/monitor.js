// Мониторинг: (1) изменения редакций актов базы, (2) новые акты на официальном портале опубликования,
// (3) приближающиеся сроки. Для каждой компании уведомление создаётся, только если изменение её касается:
// по прямой ссылке требования на акт либо по оценке классификатора применимости.
import * as sb from './supabase.js';
import * as kv from './kv.js';
import { ingestSources } from './ingest.js';
import { invalidate } from './search.js';
import { companyReqs, deadlines, ntfSettings } from './service.js';
import { scoreEmb, model } from './classifier.js';
import { derive } from './catalog.js';
import { embed } from './embed.js';
import { cfg } from './config.js';
import * as jev from './jev.js';
import * as judge from './judge.js';

let mailer = null;
export async function sendEmail(to, subject, text) {
  if (!cfg.smtp || !to) return false;
  mailer ??= (await import('nodemailer')).default.createTransport(cfg.smtp);
  await mailer.sendMail({ from: cfg.smtp.from, to, subject, text });
  return true;
}

export async function notify(company, n) {
  const s = await ntfSettings(company.id), kindKey = n.kind === 'pub' ? 'newreq' : n.kind;
  if (s.kinds[kindKey] === false) return null;
  // уникальность (company_id, dedup): повторное уведомление о том же изменении не создаётся
  const [row] = await sb.insert('notifications?on_conflict=company_id,dedup',
    { company_id: Number(company.id), kind: n.kind, title: n.title, body: n.body, todo: n.todo || '', req_code: n.req || null, url: n.url || null, dedup: n.dedup },
    { prefer: 'resolution=ignore-duplicates,return=representation' });
  if (!row) return null;
  if (s.on && s.ch.email && s.freq === 'now' && s.email) {
    try {
      const NL = String.fromCharCode(10);
      const text = [n.title, '', n.body + (n.todo ? NL + NL + 'Что сделать: ' + n.todo : ''),
        '', n.url || '', '', 'Открыть чек-лист: ' + cfg.publicUrl].join(NL);
      if (await sendEmail(s.email, `Базис.Комплаенс: ${n.title}`, text)) await sb.update('notifications', `id=eq.${row.id}`, { sent_at: new Date().toISOString() });
    } catch (e) { console.error('email:', e.message); }
  }
  return Number(row.id);
}
const companies = () => sb.select('companies?select=*');

export async function checkSources({ log = () => {} } = {}) {
  const res = await ingestSources({ maxAgeH: 0, log }), changed = res.filter(r => r.changed);
  if (res.some(r => r.reindexed || r.isNew)) invalidate();
  for (const ch of changed) {
    const doc = await sb.one(`documents?select=*&code=eq.${encodeURIComponent(ch.code)}`), refs = [...new Set((ch.freshChunks || []).map(c => c.ref).filter(Boolean))].slice(0, 6);
    for (const c of await companies()) {
      const { on } = await companyReqs(c), linked = on.filter(r => r.doc === ch.code);
      // уведомляем только о редакциях актов, на которых держатся применимые требования компании:
      // оценка классификатора по эмбеддингу документа слишком грубая и давала 100% чужим законам
      if (!linked.length) continue;
      await notify(c, { kind: 'law', title: `Изменилась редакция: ${doc.short}`,
        body: `Обновлено фрагментов: ${ch.added}${refs.length ? ' (' + refs.join(', ') + ')' : ''}. На этот акт опираются ваши требования: ${linked.slice(0, 3).map(r => '«' + r.s + '»').join(', ')}.`,
        todo: 'Сверьте пункты чек-листа с новой редакцией — задайте вопрос ИИ-юристу по изменившимся пунктам.',
        req: linked[0]?.code, url: doc.source_url, dedup: `law:${ch.code}:${doc.content_hash.slice(0, 12)}` });
    }
  }
  return { checked: res.length, changed: changed.map(c => c.code), errors: res.filter(r => r.error).map(r => r.code) };
}

const fmt = d => `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}.${d.getFullYear()}`;
export async function checkPublications({ days = 3, log = () => {} } = {}) {
  const from = fmt(new Date(Date.now() - days * 864e5)), fresh = [];
  for (const block of ['president', 'government', 'federal_authorities']) {
    for (let page = 1; page <= 3; page++) {
      try {
        const r = await fetch(`http://publication.pravo.gov.ru/api/Documents?PageSize=100&Index=${page}&Block=${block}&PublishDateFrom=${from}`, { signal: AbortSignal.timeout(30000) });
        if (!r.ok) break; const d = await r.json();
        for (const it of d.items || []) { if (await sb.one(`publications?select=eo&eo=eq.${encodeURIComponent(it.eoNumber)}`)) continue; fresh.push({ eo: it.eoNumber, title: it.complexName.replace(/\s+/g, ' ').trim(), published: it.publishDateShort.slice(0, 10), url: `http://publication.pravo.gov.ru/document/${it.eoNumber}` }); }
        if (page >= (d.pagesTotalCount || 1)) break;
      } catch (e) { log(`  портал опубликования (${block}): ${e.message}`); break; }
    }
  }
  if (!fresh.length) return { fresh: 0, notified: 0 };
  const uniq = [...new Map(fresh.map(f => [f.eo, f])).values()];
  const embs = await embed(uniq.map(f => f.title), 'passage'); let notified = 0;
  await sb.insert('publications', uniq.map((f, i) => ({ eo: f.eo, title: f.title, published: f.published, url: f.url, embedding: sb.vecText(embs[i]) })),
    { prefer: 'resolution=ignore-duplicates,return=minimal' });
  if (!model() || (await kv.get('monitor.pubSeeded')) !== true) { await kv.set('monitor.pubSeeded', true); return { fresh: uniq.length, notified: 0, seeded: true }; } // первая загрузка — только запоминаем, без уведомлений
  const picked = new Map(); // одинаковые профили оцениваются GigaChat один раз за проверку
  for (const c of await companies()) {
    const p = derive(c), thr = Math.max(model().threshold, .75);
    let scored = uniq.map((f, i) => ({ f, s: scoreEmb(p, embs[i]) })), cut = thr;
    // с Jev: локальная модель делает грубый отбор 40 кандидатов, окончательную оценку даёт Noul
    if (jev.enabled()) { try { scored = await jev.scorePublications(c, scored.sort((a, b) => b.s - a.s).slice(0, 40).map(x => x.f)); cut = .8; } catch (e) { log('  jev: ' + e.message); } }
    // с GigaChat: локальный классификатор отбирает 30 кандидатов, судья выбирает из них и объясняет, что меняется
    else if (judge.enabled()) {
      try {
        const key = judge.describe(c);
        if (!picked.has(key)) picked.set(key, await judge.pickPublications(c, scored.filter(x => !/^(Распоряжение|Указ)/.test(x.f.title)).sort((a, b) => b.s - a.s).slice(0, 30).map(x => x.f)));
        scored = picked.get(key).map(x => ({ ...x, s: 1 })); cut = 1;
      } catch (e) { log('  gigachat-судья: ' + e.message); }
    }
    const top = scored.filter(x => x.s >= cut && !/^(Распоряжение|Указ)/.test(x.f.title)).sort((a, b) => b.s - a.s).slice(0, 3);
    for (const { f, s, why } of top) if (await notify(c, { kind: 'pub', title: 'Опубликован акт, который может касаться вашего бизнеса', body: `${f.title} ${why ? 'Что меняется: ' + why.replace(/\.?$/, '.') : `Оценка применимости к вашему профилю: ${Math.round(s * 100)}%.`}`, todo: 'Откройте текст на официальном портале и проверьте, меняет ли он ваши обязанности.', url: f.url, dedup: 'pub:' + f.eo })) notified++;
  }
  return { fresh: uniq.length, notified };
}

export async function checkDeadlines() {
  let n = 0; const today = new Date(new Date().toDateString());
  for (const c of await companies()) {
    const { on, docs } = await companyReqs(c);
    for (const d of deadlines(on, docs)) {
      const left = Math.round((new Date(d.date) - today) / 864e5), stage = left <= 7 ? 7 : left <= 30 ? 30 : left <= 60 ? 60 : 0;
      if (!stage) continue;
      if (await notify(c, { kind: 'due', title: `Срок через ${left} дн.: ${d.title}`, body: `${d.date.split('-').reverse().join('.')} — ${d.note}.`, todo: 'Откройте пункт чек-листа и проверьте готовность.', req: d.code, dedup: `${d.key}:${stage}` })) n++;
    }
  }
  return { notified: n };
}

let running = false;
export async function runMonitor({ sources = true, log = () => {} } = {}) {
  if (running) return { skipped: true }; running = true;
  try {
    const out = { startedAt: new Date().toISOString() };
    if (sources) out.sources = await checkSources({ log });
    out.publications = await checkPublications({ log });
    out.deadlines = await checkDeadlines();
    await kv.set('monitor.lastRun', new Date().toISOString()); await kv.set('monitor.lastResult', out);
    return out;
  } finally { running = false; }
}
