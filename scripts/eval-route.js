// Привязка вопроса к пункту чек-листа: локальная эвристика, GigaChat-судья (отдельный запрос) и планировщик поиска
// (server/planner.js — им пользуется чат: тот же ответ модели задаёт и пункт чек-листа, и акты для поиска).
// Запуск: node scripts/eval-route.js [модель судьи, например GigaChat-2]
import { cfg } from '../server/config.js';
import { REQUIREMENTS, derive } from '../server/catalog.js';
import { model } from '../server/classifier.js';
import { nearestReqs } from '../server/rag.js';
import { expand } from '../server/search.js';
import { embedOne } from '../server/embed.js';
import * as judge from '../server/judge.js';
import { plan } from '../server/planner.js';

if (process.argv[2]) cfg.gigachat.judgeModel = process.argv[2];
const cafe = { industry: 'catering', okved: '56.10', employees: 12, area: 84, premises: 'rent', flags: { cash: true, pdn: true, online: true, signage: true, alcohol: true, ads: true, music: true, terrace: true } };
const p = derive(cafe), reqs = REQUIREMENTS.filter(r => r.rule(p)), mine = new Set(reqs.map(r => r.code));
const CASES = [
  ['Сколько огнетушителей нужно на 84 метра?', 'fire-ext'], ['Какой штраф, если нет огнетушителей?', 'fire-ext'],
  ['Как часто инструктировать персонал по пожарке?', 'fire-train'], ['Нужно ли вешать схему эвакуации?', 'fire-evac-plan'],
  ['Кто должен обслуживать пожарную сигнализацию — я или арендодатель?', 'fire-alarm'], ['Как часто чистить вытяжку на кухне?', 'fire-kitchen'],
  ['У повара закончилась медкнижка, что делать?', 'san-medbook'], ['Надо ли каждый день записывать температуру в холодильниках?', 'san-temp'],
  ['Нужно ли подавать уведомление в Роспотребнадзор при открытии кафе?', 'san-notify'], ['Что обязательно писать в меню?', 'san-menu'],
  ['Можно ли гостям курить кальян в зале?', 'san-smoke'], ['Нужно ли регистрироваться в Роскомнадзоре, если на сайте форма бронирования?', 'pd-notify'],
  ['Гости оставляют телефон при бронировании — нужна ли галочка согласия?', 'pd-consent'], ['Можно ли хранить базу клиентов в Google Таблицах?', 'pd-local|pd-cross'],
  ['Надо ли ставить пометку «реклама» на посты в телеграм-канале?', 'ads-erid'], ['Можно ли выкладывать фото коктейлей с алкоголем в соцсетях?', 'ads-alcohol'],
  ['Нужно ли платить РАО за музыку в зале?', 'ip-music'], ['Официант первую неделю работает без договора — это нарушение?', 'lab-contracts'],
  ['Как часто делать спецоценку рабочих мест?', 'lab-sout'], ['Когда нужно утвердить график отпусков?', 'lab-vacation'],
  ['В какие дни платить зарплату?', 'lab-salary'], ['Нужно ли пробивать чек при оплате по QR-коду?', 'kkt-check'],
  ['Когда менять фискальный накопитель?', 'kkt-fn'], ['До скольки можно продавать алкоголь?', 'alc-rules'],
  ['Нужна ли лицензия, чтобы продавать пиво?', 'alc-license'], ['Какого размера может быть вывеска?', 'sign-rules'],
  ['Название кафе на английском — можно ли такую вывеску?', 'sign-russian'], ['Куда девать отработанное фритюрное масло?', 'waste-oil'],
  ['Нужно ли согласовывать летнюю веранду?', 'terrace'], ['Кто заключает договор на вывоз мусора — я или арендодатель?', 'waste-contract'],
  ['Как приготовить борщ?', ''], ['Как зарегистрировать товарный знак?', ''], ['Какая сейчас ставка по ипотеке?', ''],
];
const ok = (got, exp) => exp ? exp.split('|').includes(got) : !got;
let L = 0, G = 0, P = 0, ms = 0, pms = 0; const mdl = model();
console.log(`Чек-лист кафе: ${reqs.length} требований · судья: ${cfg.gigachat.judgeModel}\n`);
for (const [question, exp] of CASES) {
  const qx = expand(question), near = nearestReqs(qx, await embedOne(qx, 'query'), mdl);
  const loc = near.find(n => mine.has(n.r.code) && n.s >= .86)?.r.code || null;
  const t0 = Date.now(); let g = { code: null, onTopic: null }, err = '';
  try { g = await judge.routeQuestion(question, reqs); } catch (e) { err = e.message; }
  ms += Date.now() - t0; L += ok(loc, exp); G += ok(g.code, exp);
  const t1 = Date.now(), p = await plan(question, reqs); pms += Date.now() - t1; P += ok(p.code, exp);
  console.log(`${ok(loc, exp) ? '✓' : '✗'} ${ok(g.code, exp) ? '✓' : '✗'} ${ok(p.code, exp) ? '✓' : '✗'}  ${question}\n      ожидалось: ${exp || '—'} | локально: ${loc || '—'} | GigaChat: ${g.code || '—'}${g.onTopic === false ? ' (не по теме)' : ''}${err ? ' ОШИБКА ' + err : ''} | планировщик: ${p.code || '—'}${p.onTopic === false ? ' (не по теме)' : ''}${p.source === 'llm' ? '' : ' (без модели)'}`);
}
console.log(`\nЛокальная эвристика: ${L}/${CASES.length} · GigaChat-судья: ${G}/${CASES.length} · ${Math.round(ms / CASES.length)} мс на вопрос · планировщик: ${P}/${CASES.length} · ${Math.round(pms / CASES.length)} мс на вопрос · токенов всего: ${judge.usage.tokens}`);
process.exit(0);
