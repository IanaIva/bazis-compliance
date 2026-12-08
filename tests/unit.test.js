import test from 'node:test';
import assert from 'node:assert/strict';
import { REQUIREMENTS, NEGATIVES, CATALOG, GROUPS, INDUSTRIES, FLAGS, derive, industryByOkved } from '../server/catalog.js';
import { SOURCES } from '../server/sources.js';
import { stem, tokenize, chunkParagraphs } from '../server/text.js';
import { profileVec, FEATS, synthProfiles } from '../server/classifier.js';

const prof = (industry, o = {}) => derive({ industry, employees: 5, area: 80, premises: 'rent', flags: {}, ...o });
const applies = (p) => new Set(REQUIREMENTS.filter(r => r.rule(p)).map(r => r.code));

test('каталог: коды уникальны, у каждого требования есть шаги, группа и существующий акт', () => {
  assert.equal(new Set(CATALOG.map(r => r.code)).size, CATALOG.length);
  const docs = new Set(SOURCES.map(s => s.code));
  for (const r of REQUIREMENTS) {
    assert.ok(r.steps.length >= 1, r.code); assert.ok(GROUPS[r.g], r.code); assert.ok(r.t && r.d && r.law && r.why, r.code);
    if (r.doc) assert.ok(docs.has(r.doc), `${r.code}: акт ${r.doc} отсутствует в реестре источников`);
    if (r.sev === 'risk') assert.ok(r.fine, `${r.code}: у требования с риском должна быть указана ответственность`);
  }
  assert.ok(NEGATIVES.every(n => n.rule(prof('catering')) === false));
});

test('правила: перечни различаются по отраслям и признакам', () => {
  const cafe = applies(prof('catering', { employees: 12, flags: { cash: true, alcohol: true } })), office = applies(prof('office')), solo = applies(prof('office', { employees: 0, premises: 'none' }));
  assert.ok(cafe.has('san-hyg-journal') && cafe.has('alc-license') && cafe.has('kkt-reg') && cafe.has('fire-ext'));
  assert.ok(!office.has('san-hyg-journal') && !office.has('alc-license') && !office.has('kkt-reg'));
  assert.ok(office.has('lab-sout') && office.has('fire-ext') && office.has('pd-notify'));
  assert.deepEqual([...solo], ['tax-report']);
  assert.ok(!applies(prof('office', { flags: { alcohol: false, terrace: true } })).has('terrace'), 'веранда — только у общепита');
  assert.ok(applies(prof('beauty', { flags: { medical: true } })).has('san-med-license'));
  assert.ok(!applies(prof('retail_nonfood', { flags: { medical: true } })).has('san-med-license'));
});

test('пороговые правила по численности и площади', () => {
  assert.ok(!applies(prof('office', { employees: 35 })).has('lab-quota')); assert.ok(applies(prof('office', { employees: 36 })).has('lab-quota'));
  assert.ok(!applies(prof('office', { employees: 50 })).has('lab-ot-service')); assert.ok(applies(prof('office', { employees: 51 })).has('lab-ot-service'));
  assert.ok(!applies(prof('retail_nonfood', { employees: 3, area: 60 })).has('fire-evac-plan')); assert.ok(applies(prof('retail_nonfood', { employees: 3, area: 160 })).has('fire-evac-plan'));
});

test('ОКВЭД → вид деятельности', () => {
  assert.equal(industryByOkved('56.10'), 'catering'); assert.equal(industryByOkved('47.11'), 'retail_food'); assert.equal(industryByOkved('47.71'), 'retail_nonfood');
  assert.equal(industryByOkved('96.02'), 'beauty'); assert.equal(industryByOkved('10.71'), 'production'); assert.equal(industryByOkved('62.01'), 'office');
});

test('стеммер и токенизация', () => {
  assert.equal(stem('огнетушители'), stem('огнетушителей')); assert.equal(stem('персональных'), stem('персональные')); assert.equal(stem('штрафа'), stem('штраф'));
  assert.deepEqual(tokenize('Нужна ли СОУТ по 426-ФЗ?').includes('426'), true);
  assert.ok(!tokenize('и в на по').length);
});

test('разбиение на фрагменты: статья — новая единица, длинная статья делится', () => {
  const long = 'Текст части статьи с содержательным требованием к организации. '.repeat(12);
  const ch = chunkParagraphs([{ kind: 'h', text: 'Глава 1. Общие положения' }, { kind: 'art', text: 'Статья 1. Сфера действия' }, { kind: 'p', text: long }, { kind: 'p', text: long }, { kind: 'p', text: long },
    { kind: 'art', text: 'Статья 2.1. Понятия' }, { kind: 'p', text: 'Короткий, но содержательный абзац статьи второй точка один.' }]);
  assert.ok(ch.length >= 3); assert.equal(ch[0].ref, 'ст. 1'); assert.equal(ch.at(-1).ref, 'ст. 2.1'); assert.match(ch[1].text, /продолжение/); assert.match(ch[0].heading, /Глава 1/);
  const pts = chunkParagraphs([{ kind: 'p', text: '60. ' + long }, { kind: 'p', text: '61. ' + long }]); assert.deepEqual(pts.map(c => c.ref), ['п. 60', 'п. 61']);
});

test('признаки профиля для классификатора', () => {
  const v = profileVec(prof('catering', { employees: 12, flags: { cash: true } }));
  assert.equal(v.length, FEATS.length); assert.equal(v[FEATS.indexOf('ind:catering')], 1); assert.equal(v[FEATS.indexOf('ind:office')], 0);
  assert.equal(v[FEATS.indexOf('flag:cash')], 1); assert.equal(v[FEATS.indexOf('emp:6-15')], 1); assert.equal(v[FEATS.indexOf('flag:food')], 1);
  const s = synthProfiles(60); assert.equal(s.length, 60); assert.ok(INDUSTRIES.every(i => s.some(p => p.industry === i.id))); assert.ok(FLAGS.length >= 10);
});

test('GigaChat-судья: разбор ответов и защита от мусора (без обращения к сети)', async () => {
  const judge = await import('../server/judge.js');
  const reqs = [{ code: 'fire-ext', s: 'Огнетушители', t: 'Огнетушители по нормам' }, { code: 'kkt-check', s: 'Чек', t: 'Чек при каждом расчёте' }];
  let prompt = ''; const fake = text => async (m) => { prompt = m[1].content; return { text, usage: { total_tokens: 10 } }; };
  assert.deepEqual(await judge.routeQuestion('нужен ли чек?', reqs, { chat: fake('```json\n{"n": 2, "on_topic": true}\n```') }), { code: 'kkt-check', onTopic: true });
  assert.match(prompt, /1\. Огнетушители: Огнетушители по нормам\n2\. Чек/);
  assert.deepEqual(await judge.routeQuestion('борщ', reqs, { chat: fake('{"n": 0, "on_topic": false}') }), { code: null, onTopic: false });
  assert.deepEqual(await judge.routeQuestion('?', reqs, { chat: fake('{"n": 7}') }), { code: null, onTopic: null });
  assert.deepEqual(await judge.routeQuestion('?', reqs, { chat: fake('не знаю') }), { code: null, onTopic: null });
  const company = { industry: 'catering', employees: 12, area: 84, premises: 'rent', flags: { alcohol: true }, name: 'ООО «Секрет»', inn: '7700000000' };
  const pubs = [{ title: 'Акт А' }, { title: 'Акт Б' }];
  const out = await judge.pickPublications(company, pubs, { chat: fake('[{"n": 2, "why": "новые правила"}, {"n": 2, "why": "повтор"}, {"n": 9, "why": "нет такого"}]') });
  assert.deepEqual(out, [{ f: pubs[1], why: 'новые правила' }]);
  assert.ok(!prompt.includes('Секрет') && !prompt.includes('7700000000') && prompt.includes('продаём алкоголь'));
  assert.deepEqual(await judge.pickPublications(company, pubs, { chat: fake('{"n": 1}') }), []);
});

test('Jev: формат запроса и разбор ответов (без обращения к сети)', async () => {
  const { cfg } = await import('../server/config.js'); const jev = await import('../server/jev.js');
  cfg.jev.key = 'test-key'; let sent = null;
  const fake = async (url, opt) => { sent = { url, auth: opt.headers.Authorization, body: JSON.parse(opt.body) };
    const answers = {}; for (const [k, qn] of Object.entries(sent.body.questions)) answers[k] = qn.type === 'noul' ? { type: 'noul', noul: .9 } : { type: 'choice', choice: 'fire-ext', confidence: .8, probabilities: { 'fire-ext': .7, no_match: .1 } };
    return { ok: true, status: 200, text: async () => JSON.stringify({ model: 'jev-1.14.0', answers, usage: { input_tokens: 100, output_tokens: 5 } }) }; };
  const company = { industry: 'catering', okved: '56.10', employees: 12, area: 84, premises: 'rent', flags: { cash: true, alcohol: false }, name: 'ООО «Секрет»', inn: '7700000000' };
  const st = jev.companyState(company);
  assert.ok(!JSON.stringify(st).includes('Секрет') && !JSON.stringify(st).includes('7700000000'), 'название и ИНН не уходят во внешний сервис');
  assert.ok(st.company.features.includes('Принимаем оплату от физлиц') && st.company.absent.includes('Продаём алкоголь или пиво'));
  const r = await jev.routeQuestion('нужны ли огнетушители?', [{ code: 'fire-ext', s: 'Огнетушители', t: 'Огнетушители по нормам' }], { fetchImpl: fake });
  assert.equal(sent.url, cfg.jev.url); assert.equal(sent.auth, 'Bearer test-key'); assert.equal(sent.body.model, cfg.jev.model);
  assert.equal(sent.body.questions.req.type, 'choice'); assert.ok(sent.body.questions.req.criteria.no_match); assert.equal(sent.body.state.question, 'нужны ли огнетушители?');
  assert.deepEqual([r.code, r.p, r.onTopic], ['fire-ext', .7, .9]);
  const pubs = await jev.scorePublications(company, [{ title: 'О внесении изменений в Правила противопожарного режима' }], { fetchImpl: fake });
  assert.equal(pubs[0].s, .9); assert.equal(sent.body.questions.p0.type, 'noul');
  assert.notEqual(jev.profileHash(company), jev.profileHash({ ...company, employees: 13 }));
  cfg.jev.key = '';
});

test('ответ по схеме: разбор JSON, оборванного JSON и обычного текста', async () => {
  const { parseSgr } = await import('../server/rag.js');
  assert.deepEqual(parseSgr('```json\n{"evidence": "1 — срок", "answerable": true, "cite": [1, 9, 1], "answer": "Срок — 10 дней [1]."}\n```', 3), { answer: 'Срок — 10 дней [1].', cite: [1], answerable: true });
  assert.deepEqual(parseSgr('{"evidence": "", "answerable": false, "cite": [], "answer": "В базе НПА не нашлось нормы"}', 3), { answer: 'В базе НПА не нашлось нормы', cite: [], answerable: false });
  const cut = parseSgr('{"evidence": "2 — штраф", "answerable": true, "cite": [2], "answer": "Штраф для юрлиц [2]. Что сделать: устранить', 3);
  assert.equal(cut.answer, 'Штраф для юрлиц [2]. Что сделать: устранить'); assert.deepEqual(cut.cite, [2]);
  assert.equal(parseSgr('Нужно уведомить Роскомнадзор [1].', 3), null); assert.equal(parseSgr('{"cite": [1]}', 3), null);
});

test('планировщик поиска: разбор вопроса без модели и ответ модели', async () => {
  const { plan, regexPlan } = await import('../server/planner.js'); const { allDocs } = await import('../server/search.js');
  // база НПА теперь в Supabase: без него проверяем только разбор, не зависящий от актов
  let docs = []; try { docs = await allDocs(); } catch (e) { console.log('  (Supabase недоступен — проверки по базе актов пропущены:', e.message, ')'); }
  const codes = new Set(docs.map(d => d.code)), reqs = [{ code: 'fire-ext', s: 'Огнетушители', t: 'Огнетушители по нормам' }, { code: 'kkt-check', s: 'Чек', t: 'Чек при каждом расчёте' }];
  const none = await regexPlan('Сколько нужно огнетушителей?'); assert.deepEqual([none.source, none.docs, none.arts, none.route, none.k], ['regex', [], [], 'general', 6]);
  assert.equal((await regexPlan('Чем я рискую без кассы на 84 метрах?')).fine, true); assert.deepEqual((await regexPlan('В 2020 году было 152 проверки по ФЗ')).arts, []);
  if (codes.has('tk') && codes.has('fz152') && codes.has('koap')) { // проверки на загруженной базе НПА
    const a = await regexPlan('Что говорит статья 136 ТК РФ?'); assert.deepEqual([a.docs, a.arts, a.route], [['tk'], [{ doc: 'tk', ref: 'ст. 136' }], 'law']);
    assert.deepEqual((await regexPlan('Что написано в ст. 22 закона 152-ФЗ?')).arts, [{ doc: 'fz152', ref: 'ст. 22' }]);
    assert.deepEqual((await regexPlan('Какой штраф за нарушение ФЗ № 152?')).docs, ['fz152', 'koap']); assert.equal((await regexPlan('Какой штраф по 152-ФЗ?')).route, 'fine');
    assert.ok(!(await regexPlan('У меня 1520 чеков в месяц, это много?')).docs.includes('fz152'));
  }
  let prompt = ''; const fake = text => async (m) => { prompt = m[1].content; return { text, usage: { total_tokens: 10 } }; };
  const p = await plan('Нужен ли чек при оплате по QR?', reqs, { chat: fake('{"n": 2, "on_topic": true, "fine": false, "docs": ["A1", "A999"], "queries": ["кассовый чек расчет", "", 7, "применение ККТ безналичный расчет"]}') });
  assert.deepEqual([p.source, p.code, p.onTopic, p.fine, p.queries], ['llm', 'kkt-check', true, false, ['кассовый чек расчет', 'применение ККТ безналичный расчет']]);
  assert.match(prompt, /1\. Огнетушители: Огнетушители по нормам\n2\. Чек/); assert.ok(p.docs.length <= 1);
  if (codes.size) { assert.match(prompt, /A1\. /); assert.equal(p.docs.length, 1); }
  const bad = await plan('Какой штраф?', reqs, { chat: fake('не знаю') }); assert.deepEqual([bad.source, bad.fine, bad.code], ['regex', true, null]);
  const err = await plan('?', reqs, { chat: async () => { throw new Error('сеть'); } }); assert.equal(err.source, 'regex');
});