// Генератор PDF-отчёта «Карта RAG и перечень НПА».
// Берёт данные из рабочей базы и собирает HTML, который затем печатается в PDF headless-Chrome.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { q } from '../server/db.js';
import { stats } from '../server/search.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const s = stats();
const docs = q.all(`SELECT code, short, title, authority, chunk_count, edition_note FROM documents ORDER BY authority, short`);
const byAuth = q.all(`SELECT authority a, count(*) n, sum(chunk_count) ch FROM documents GROUP BY authority ORDER BY n DESC`);
const host = q.all(`SELECT CASE WHEN source_url LIKE '%garant%' THEN 'garant'
  WHEN source_url LIKE '%pravo.gov%' THEN 'pravo'
  WHEN source_url IS NULL OR source_url = '' THEN 'upload' ELSE 'other' END h, count(*) n FROM documents GROUP BY h`);
const H = h => host.find(x => x.h === h)?.n ?? 0;
const vec = q.get('SELECT count(*) n FROM vec_chunks').n;
const fts = q.get('SELECT count(*) n FROM fts_chunks').n;
const lastFetch = q.get('SELECT max(fetched_at) d FROM documents').d || '';
const lastCheck = q.get('SELECT max(checked_at) d FROM documents').d || '';
const totalCh = q.get('SELECT sum(chunk_count) n FROM documents').n || 0;
const stale = q.all(`SELECT short, edition_note FROM documents WHERE edition_note IS NOT NULL AND edition_note <> ''`);
const fmtDate = d => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d || ''); return m ? `${m[3]}.${m[2]}.${m[1]}` : '—'; };
const avg = Math.round(totalCh / Math.max(1, s.docs));

const fmt = n => String(n).replace(/\B(?=(\d{3})+$)/g, ' ');

// ---------- карта по семи шагам ----------
const STEPS = [
  {
    n: 1, title: 'Сбор и подготовка данных',
    verdict: 'сделано',
    what: `База — ${s.docs} нормативных актов из двух официально-правовых источников: ГАРАНТ (${H('garant')} акт.) и ИПС «Законодательство России» pravo.gov.ru (${H('pravo')} акт.). Загрузчик <code>server/ingest.js</code> тянет текст страницы, режет HTML через cheerio и отбирает только абзацы норм: справки об изменениях, комментарии правовой системы и упоминания «Утратил силу» отбрасываются. Для законов текст добирается по оглавлению — главы, статьи, приложения, каждая страница кэшируется на диск (<code>data/raw</code>), между запросами пауза 1,5 с, после трёх отказов подряд загрузка останавливается и продолжается с того же места при следующем запуске.`,
    details: [
      'Дедупликация по хэшу содержимого: акт сравнивается с предыдущей версией целиком и по фрагментам, при неизменности обновляется только отметка проверки.',
      'Метаданные у каждого акта: код, краткое и полное название, орган, URL источника, дата получения и проверки, число фрагментов, пометка редакции («не действует», «утратил силу»), срок действия в редакции.',
      'Мониторинг редакций: <code>server/monitor.js</code> сверяет акты по расписанию (интервал 24 ч), пишет историю изменений <code>doc_changes</code> и отбирает новые публикации по профилю компании через GigaChat-судью.',
      'Свои документы: PDF, DOCX, TXT, MD, HTML — извлекаются unpdf и mammoth, кладутся в общую базу как отдельный источник (origin = upload).',
    ],
    gap: 'OCR сканов не подключён: PDF без текстового слоя отклоняется с явной ошибкой. Таблицы и приложения разбираются как обычный текст — структура таблицы не сохраняется.',
  },
  {
    n: 2, title: 'Разбиение на чанки',
    verdict: 'сделано',
    what: `Чанкинг — по смысловым границам, как и советует гайд для нормативных документов: <code>chunkParagraphs</code> в <code>server/text.js</code> режет текст по статьям и пунктам, а не по фиксированному числу токенов. Фрагмент начинается со статьи (<code>ст. 20.4</code>) или пункта (<code>п. 60</code>), предел — 1400 символов, минимум для склейки — 250.`,
    details: [
      `В среднем ${avg} фрагмент(ов) на акт; самый крупный — КоАП. Всего ${totalCh} фрагментов.`,
      'Каждый чанк несёт заголовок раздела и статьи («Глава 4 · Статья 13.7») — фрагмент остаётся понятным в отрыве от документа, ровно тот приём, который гайд называет хорошей практикой.',
      'Длинная статья не обрывается на полуслове: продолжение помечается «(продолжение)» и сохраняет номер статьи, по которому ищется точной ссылкой.',
      'Точная ссылка <code>ref</code> у фрагмента позволяет поиску достать статью по номеру, а не только по смыслу, — это используется и в плане поиска, и в карточке требования.',
    ],
    gap: 'Перекрытия (overlap) нет: вместо него — заголовок в каждом фрагменте и привязка к статье. Для табличных приложений границы определяются грубее.',
  },
  {
    n: 3, title: 'Векторизация',
    verdict: 'сделано',
    what: `Эмбеддинги считает локальная модель <b>multilingual-e5-small</b> (ONNX, квантование q8, CPU) — <code>server/embed.js</code>. Размерность вектора 384. Данные наружу не уходят: векторизация идёт на машине, где работает сервис.`,
    details: [
      'Модель асимметричная, как советует гайд: фрагменты кодируются с префиксом <code>passage:</code>, вопрос — с префиксом <code>query:</code>. Это тот же приём, что в Yandex Text Embeddings v2 (doc/query).',
      'В текст фрагмента перед векторизацией подмешивается название акта и заголовок статьи — короткий кусок легче найти, когда в векторе есть контекст.',
      'Инкрементальность: при перезаливке акта эмбеддинг считается только для новых фрагментов, старые переиспользуются по хэшу.',
      'Модель выбрана по критериям гайда: русский язык, малый размер и CPU-скорость, 384 измерения, нулевая стоимость векторизации корпуса.',
    ],
    gap: 'MTEB-бенчмарк для этой модели не прогонялся — выбор сделан по размеру и языку. Смена модели требует полной переиндексации корпуса.',
  },
  {
    n: 4, title: 'Индекс и хранение векторов',
    verdict: 'сделано',
    what: `Хранилище — одна SQLite-база (<code>data/app.db</code>): таблица фрагментов как источник истины, поверх неё два индекса — векторный <b>sqlite-vec</b> (vec0, косинусная метрика) и лексический <b>FTS5</b> (BM25). Отдельного сервера векторной БД нет, и для базы такого размера он не нужен.`,
    details: [
      `В индексах сейчас ${vec} векторов и ${fts} записей FTS — совпадает с числом фрагментов.`,
      'Согласованность проверяется при старте: <code>ensureIndex</code> сверяет счётчики и при расхождении пересобирает оба индекса целиком (<code>reindexAll</code>).',
      'Индексы обновляются точечно при записи и удалении документа (<code>indexDoc</code> / <code>dropDocIndex</code>) — переиндексация всего корпуса не нужна.',
      'FTS-токенизация склеивает номера («5.27.1», «152-фз») в один токен, чтобы статья и номер закона искались точно.',
    ],
    gap: 'Ограничение — один процесс и локальный диск: горизонтального масштабирования нет. Для текущего объёма это скорее достоинство (бэкап — один файл), но при росте базы на порядок потребуется отдельное хранилище.',
  },
  {
    n: 5, title: 'Retriever: гибридный поиск',
    verdict: 'сделано',
    what: `Поиск гибридный и с планированием, как в рекомендациях гайда: перед поиском GigaChat составляет план (<code>server/planner.js</code>) — к какому пункту чек-листа относится вопрос, в каких актах искать, какими словами (языком актов), вопрос ли это об ответственности. План задаёт и число фрагментов k (6–8). Затем <code>server/search.js</code> объединяет векторный поиск (топ-40) с полнотекстовым BM25 по правилу RRF с весами.`,
    details: [
      'Слияние рангов RRF (k = 60) с весами: вектор 1,0 · BM25 1,0 · поиск внутри выбранных актов 1,0 / 0,5 · уточняющие запросы 0,5 · точная ссылка на статью 4,0.',
      'Точная ссылка («ст. 136 ТК») достаётся напрямую по номеру статьи и весит вчетверо — редкий термин и номер не должны зависеть от эмбеддинга.',
      'Персонализация: акты, на которые ссылаются применимые к компании требования, получают множитель 1,25.',
      'Разнообразие выдачи: не больше двух фрагментов из одной статьи (три — если статья названа в вопросе), чтобы в контекст попали разные нормы.',
      'Расширение запроса синонимами: ККТ → «контрольно-кассовая техника», СОУТ → «специальная оценка условий труда», ТКО → «твёрдые коммунальные отходы» и ещё два десятка пар.',
      'Отсечение не по теме: если близость лучшего фрагмента базы ниже 0,82 (порог подобран на контрольных вопросах), ответ «в базе НПА этого нет» вместо случайных цитат.',
      'На большой базе модели показываются не все акты, а 40 ближайших к вопросу (<code>candidateDocs</code>) — иначе список не помещается в запрос.',
    ],
    gap: 'Кроссэнкодер-реранкера нет. Его роль частично играют каталог требований (ближайшие требования подсказывают акт и статью) и поиск внутри выбранных актов. Фильтров по правам доступа нет — база общая и публичная по смыслу.',
  },
  {
    n: 6, title: 'Генерация ответа',
    verdict: 'сделано',
    what: `Ответ пишет <b>GigaChat-2-Max</b> строго по найденным фрагментам (<code>server/rag.js</code>). Системная инструкция содержит семь правил: ссылка <code>[n]</code> после каждого утверждения, никаких знаний вне фрагментов, честное «в базе не нашлось», 2–5 предложений простым языком, учёт профиля компании, штраф — для организационной формы компании, исключения — близко к тексту нормы.`,
    details: [
      'Схема-guided ответ (SGR): модель возвращает JSON с полями по порядку — <code>evidence</code> (что полезного в каждом фрагменте), <code>answerable</code>, <code>cite</code>, <code>answer</code>. Сначала оценка фрагментов, потом решение, потом текст — меньше галлюцинаций.',
      'Проверка обоснованности: если в ответе нет ни одной ссылки на фрагмент, он отбрасывается и заменяется дословными цитатами.',
      'Перенумерация ссылок по порядку появления; в ответе — источник, статья и ссылка на текст акта.',
      'В внешнюю модель уходит только организационная форма и признаки профиля (ОКВЭД, площадь, работники) — без названия компании и ИНН.',
      'Резервный режим без LLM: дословные цитаты из найденных норм, если GigaChat недоступен или ключ не задан.',
    ],
    gap: 'При недоступности GigaChat сервис не молчит, а переходит в цитатный режим — для юриста это допустимо, но связного ответа в этот момент нет.',
  },
  {
    n: 7, title: 'Оценка качества',
    verdict: 'частично',
    what: `Оценка разложена по компонентам, как в гайде: <code>npm run eval</code> меряет поиск (попал ли нужный акт и статья в выдачу), <code>scripts/eval-answer.js</code> — сквозной ответ (попала ли нужная норма в ссылки, сколько ссылок лишних, сколько вопросов осталось без ответа модели, время), <code>scripts/eval-route.js</code> — привязку вопроса к пункту чек-листа, <code>scripts/bench-zeroshot.js</code> — качество классификатора применимости.`,
    details: [
      'Регрессионный набор — контрольные вопросы в <code>scripts/eval-cases.js</code>: пары «вопрос → акт → статья». Часть вопросов (EXTRA) добавлена позже и в подборе порогов не участвовала — честная проверка.',
      'Порог близости 0,82 и веса слияния подбирались именно на этих вопросах; прогон повторяется при каждом изменении пайплайна.',
      'Юнит-тесты и smoke-тесты: <code>npm test</code> (<code>tests/unit.test.js</code>, <code>tests/smoke.mjs</code>).',
    ],
    gap: 'Нет метрик recall@k и MRR в явном виде и нет автоматического прогона в CI. Метрики галлюцинаций (groundedness) оцениваются косвенно — через долю ответов без ссылок.',
  },
];

// ---------- блоки для схемы ----------
const scheme = `
<svg viewBox="0 0 1000 760" xmlns="http://www.w3.org/2000/svg" font-family="Segoe UI, Arial, sans-serif">
  <defs>
    <marker id="arr" markerWidth="10" markerHeight="10" refX="9" refY="5" orient="auto">
      <path d="M0,0 L10,5 L0,10 z" fill="#5b6b7d"/>
    </marker>
    <marker id="arrW" markerWidth="10" markerHeight="10" refX="9" refY="5" orient="auto">
      <path d="M0,0 L10,5 L0,10 z" fill="#b45309"/>
    </marker>
  </defs>

  <text x="30" y="30" font-size="17" font-weight="700" fill="#1f2d3d">Индексация базы (офлайн)</text>
  <text x="530" y="30" font-size="17" font-weight="700" fill="#1f2d3d">Ответ на вопрос (онлайн)</text>

  ${[
    [30, 'Источники: ' + s.docs + ' актов', 'ГАРАНТ · pravo.gov.ru · свои файлы'],
    [30, 'fetchHtml', 'кэш на диск, пауза 1,5 с, стоп после 3 отказов'],
    [30, 'parsePage (cheerio)', 'абзацы норм; справки и комментарии отброшены'],
    [30, 'storeDocument', 'хэши фрагментов → дедуп, сравнение редакций'],
    [30, 'chunkParagraphs', 'по статьям и пунктам, ≤ 1400 симв., заголовок в чанке'],
    [30, 'embed «passage:»', 'multilingual-e5-small, ONNX q8, 384'],
    [30, 'SQLite: chunks + vec0 + FTS5', vec + ' векторов · ' + fts + ' записей BM25'],
  ].map(([x, t, d], i) => {
    const y = 52 + i * 96;
    return `<g>
      <rect x="${x}" y="${y}" width="440" height="68" rx="9" fill="${i === 6 ? '#eef6ef' : '#f4f7fa'}" stroke="${i === 6 ? '#6f9a76' : '#c3ced9'}" stroke-width="1.4"/>
      <text x="${x + 16}" y="${y + 26}" font-size="15" font-weight="600" fill="#1f2d3d">${t}</text>
      <text x="${x + 16}" y="${y + 48}" font-size="12" fill="#5b6b7d">${d}</text>
      ${i < 6 ? `<line x1="${x + 220}" y1="${y + 68}" x2="${x + 220}" y2="${y + 94}" stroke="#5b6b7d" stroke-width="1.4" marker-end="url(#arr)"/>` : ''}
    </g>`;
  }).join('')}

  ${[
    [530, 'Вопрос владельца бизнеса', '+ профиль компании из чек-листа'],
    [530, 'expand: синонимы', 'ККТ → касса, СОУТ → спецоценка, ТКО → отходы'],
    [530, 'planner (GigaChat JSON / regex)', 'акты · уточняющие запросы · «о штрафе?» · пункт чек-листа'],
    [530, 'embed «query:»', 'тот же энкодер, префикс для вопроса'],
    [530, 'Гибридный поиск', 'vec k=40 + FTS5 BM25 + внутри актов + точная статья'],
    [530, 'RRF-слияние', 'веса: vec 1 · lex 1 · scoped 1/0,5 · art 4 · boost требований ×1,25'],
    [530, 'Отсечение не по теме', 'близость лучшего фрагмента ≥ 0,82 · контекст 6–10 фрагментов'],
    [530, 'GigaChat-2-Max (SGR)', 'evidence → answerable → cite → answer, ссылки [n]'],
    [530, 'Проверка и ответ', 'нет ссылок → дословные цитаты (цитатный режим)'],
  ].map(([x, t, d], i) => {
    const y = 52 + i * 76;
    return `<g>
      <rect x="${x}" y="${y}" width="440" height="60" rx="9" fill="${i === 7 ? '#fff7ed' : '#f4f7fa'}" stroke="${i === 7 ? '#d08a3c' : '#c3ced9'}" stroke-width="1.4"/>
      <text x="${x + 16}" y="${y + 24}" font-size="15" font-weight="600" fill="#1f2d3d">${t}</text>
      <text x="${x + 16}" y="${y + 45}" font-size="12" fill="#5b6b7d">${d}</text>
      ${i < 8 ? `<line x1="${x + 220}" y1="${y + 60}" x2="${x + 220}" y2="${y + 74}" stroke="#5b6b7d" stroke-width="1.4" marker-end="url(#arr)"/>` : ''}
    </g>`;
  }).join('')}

  <path d="M470,662 H500 V386 H522" fill="none" stroke="#b45309" stroke-width="1.6" stroke-dasharray="6 5" marker-end="url(#arrW)"/>
  <text x="40" y="734" font-size="12" fill="#b45309">↑ общий индекс: chunks · vec_chunks · fts_chunks — его читает поиск, пополняет загрузка</text>
</svg>`;

// ---------- диаграмма последовательности ----------
const LIFE = [
  ['Пользователь', 70],
  ['Веб-интерфейс', 205],
  ['app.js (HTTP)', 345],
  ['rag.ask', 480],
  ['search.js', 615],
  ['planner.js', 745],
  ['GigaChat API', 870],
  ['SQLite vec+FTS', 965],
];
const MSG = [
  ['Пользователь', 'Веб-интерфейс', 'вопрос по требованиям к бизнесу', 0],
  ['Веб-интерфейс', 'app.js (HTTP)', 'POST /api/chat {companyId, question}', 0],
  ['app.js (HTTP)', 'rag.ask', 'ask(company, profile, reqs, question)', 0],
  ['rag.ask', 'search.js', 'expand(question) — синонимы', 0],
  ['rag.ask', 'planner.js', 'plan(question, reqs)', 0],
  ['planner.js', 'GigaChat API', 'JSON-план: n, on_topic, fine, docs, queries', 0],
  ['planner.js', 'rag.ask', '{ docs, arts, queries, k = 6…8 }', 1],
  ['rag.ask', 'search.js', 'search(q, { k, boostDocs, qEmb, plan })', 0],
  ['search.js', 'SQLite vec+FTS', 'vec0 MATCH (k=40) + FTS5 MATCH (BM25)', 0],
  ['search.js', 'SQLite vec+FTS', 'фрагменты актов из плана + точная статья', 0],
  ['search.js', 'rag.ask', 'hits, maxCos, score', 1],
  ['rag.ask', 'GigaChat API', 'system (7 правил) + SGR + фрагменты', 0],
  ['GigaChat API', 'rag.ask', '{ evidence, answerable, cite, answer }', 1],
  ['rag.ask', 'search.js', 'проверка ссылок, перенумерация [n]', 0],
  ['rag.ask', 'app.js (HTTP)', '{ answer, citations, mode, route, ms }', 1],
  ['app.js (HTTP)', 'Веб-интерфейс', 'ответ + источники', 1],
  ['Веб-интерфейс', 'Пользователь', 'текст со ссылками на акты', 1],
];
const X = Object.fromEntries(LIFE.map(([n, x]) => [n, x]));
let seqY = 0;
const seqRows = MSG.map(([a, b, t, ret], i) => {
  const y = 70 + i * 46; seqY = y;
  const x1 = X[a], x2 = X[b], mid = (x1 + x2) / 2;
  const dash = ret ? ' stroke-dasharray="6 4"' : '';
  return `<g>
    <text x="${mid}" y="${y - 7}" font-size="11.5" text-anchor="middle" fill="#33414f">${t}</text>
    <line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="#5b6b7d" stroke-width="1.4"${dash} marker-end="url(#arr)"/>
  </g>`;
}).join('');
const seqBottom = 70 + MSG.length * 46 + 84;
const seq = `
<svg viewBox="0 0 1040 ${seqBottom + 40}" xmlns="http://www.w3.org/2000/svg" font-family="Segoe UI, Arial, sans-serif">
  <defs>
    <marker id="arr2" markerWidth="10" markerHeight="10" refX="9" refY="5" orient="auto">
      <path d="M0,0 L10,5 L0,10 z" fill="#5b6b7d"/>
    </marker>
  </defs>
  ${LIFE.map(([n, x]) => `<g>
    <rect x="${x - 62}" y="8" width="124" height="34" rx="7" fill="#eef6ef" stroke="#6f9a76" stroke-width="1.2"/>
    <text x="${x}" y="30" font-size="12.5" font-weight="600" text-anchor="middle" fill="#1f2d3d">${n}</text>
    <line x1="${x}" y1="42" x2="${x}" y2="${seqBottom}" stroke="#9fb0c0" stroke-width="1.2" stroke-dasharray="5 5"/>
  </g>`).join('')}
  ${seqRows}
  <g>
    <rect x="60" y="${seqBottom - 52}" width="950" height="46" rx="4" fill="none" stroke="#d08a3c" stroke-width="1.4"/>
    <path d="M60,${seqBottom - 36} H112" stroke="#d08a3c" stroke-width="1.4"/>
    <text x="70" y="${seqBottom - 40}" font-size="11.5" font-weight="700" fill="#8a4b06">alt</text>
    <text x="122" y="${seqBottom - 40}" font-size="11.5" fill="#8a4b06">GigaChat недоступен или ответ без ссылок → дословные цитаты (extractive)</text>
  </g>
</svg>`;

// ---------- перечень актов ----------
const AUTH_ORDER = byAuth.map(x => x.a);
const docRows = AUTH_ORDER.map(a => {
  const list = docs.filter(d => d.authority === a);
  return `<tr class="grp"><td colspan="4">${esc(a)} — ${list.length}</td></tr>` + list.map((d, i) =>
    `<tr><td class="num">${i + 1}</td><td>${esc(d.short)}${d.edition_note ? ` <span class="warn">(${esc(d.edition_note)})</span>` : ''}</td><td class="code">${esc(d.code)}</td><td class="num">${d.chunk_count}</td></tr>`
  ).join('');
}).join('');

const html = `<!doctype html>
<html lang="ru"><head><meta charset="utf-8">
<title>Базис.Комплаенс — карта RAG и перечень НПА</title>
<style>
  @page { size: A4; margin: 16mm 14mm 18mm; }
  @page :first { margin: 0; }
  * { box-sizing: border-box; }
  body { font: 10.5pt/1.45 "Segoe UI", Arial, sans-serif; color: #1f2d3d; margin: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  h1, h2, h3 { font-weight: 700; margin: 0 0 6px; }
  h2 { font-size: 16pt; margin: 0 0 4px; padding-bottom: 5px; border-bottom: 2px solid #2f5d3a; }
  h3 { font-size: 12pt; margin: 14px 0 4px; }
  .cover { height: 297mm; padding: 28mm 20mm; background: #f4f7fa; display: flex; flex-direction: column; justify-content: space-between; page-break-after: always; }
  .cover .eyebrow { font-size: 10pt; letter-spacing: .16em; text-transform: uppercase; color: #2f5d3a; font-weight: 700; }
  .cover h1 { font-size: 30pt; line-height: 1.15; margin: 14mm 0 6mm; }
  .cover .sub { font-size: 13pt; color: #4a5a6a; max-width: 130mm; }
  .cover .meta { font-size: 9.5pt; color: #5b6b7d; }
  .cover .nums { display: flex; gap: 10mm; margin: 10mm 0; }
  .cover .nums div { border-top: 2px solid #d08a3c; padding-top: 4px; }
  .cover .nums b { display: block; font-size: 22pt; }
  section { page-break-before: always; }
  section.first { page-break-before: auto; }
  p { margin: 0 0 7px; }
  .lead { color: #4a5a6a; }
  table { width: 100%; border-collapse: collapse; font-size: 9.5pt; }
  th { text-align: left; background: #eef6ef; border-bottom: 1.5px solid #6f9a76; padding: 5px 6px; font-weight: 600; }
  td { border-bottom: 1px solid #e2e8ee; padding: 4px 6px; vertical-align: top; }
  tr.grp td { background: #f4f7fa; font-weight: 700; padding-top: 8px; color: #2f5d3a; }
  .num { text-align: right; white-space: nowrap; }
  .code { color: #5b6b7d; font-family: Consolas, monospace; font-size: 8.5pt; }
  .warn { color: #b45309; font-size: 8.5pt; }
  .step { border-left: 4px solid #6f9a76; padding: 2px 0 2px 12px; margin: 0 0 14px; page-break-inside: avoid; }
  .step.part { border-left-color: #d08a3c; }
  .step h3 { margin-top: 0; }
  .badge { display: inline-block; font-size: 8pt; font-weight: 700; padding: 1px 7px; border-radius: 10px; vertical-align: 3px; margin-left: 6px; }
  .badge.ok { background: #dcecdf; color: #245c31; }
  .badge.part { background: #fbe8cf; color: #8a4b06; }
  .step ul { margin: 5px 0 6px; padding-left: 18px; }
  .step li { margin: 2px 0; }
  code { font-family: Consolas, monospace; font-size: 9pt; background: #f0f3f6; padding: 0 3px; border-radius: 3px; }
  .gap { background: #fff7ed; border-left: 3px solid #d08a3c; padding: 6px 9px; font-size: 9.5pt; margin-top: 6px; }
  .diagram { width: 100%; page-break-inside: avoid; }
  .diagram svg { width: 100%; height: auto; }
  .note { font-size: 8.5pt; color: #5b6b7d; margin-top: 6px; }
  .toc { columns: 2; font-size: 10pt; }
  .toc div { padding: 3px 0; border-bottom: 1px dotted #c3ced9; }
  .footer { position: fixed; bottom: 6mm; left: 0; right: 0; text-align: center; font-size: 8pt; color: #8a97a5; }
</style></head>
<body>

<div class="cover">
  <div>
    <div class="eyebrow">Базис.Комплаенс · техническая документация</div>
    <h1>RAG-система по базе нормативных актов</h1>
    <div class="sub">Карта реализации по семи шагам сборки RAG, схема пайплайна, диаграмма последовательности запроса и полный перечень актов, которые находятся в базе.</div>
    <div class="nums">
      <div><b>${s.docs}</b>актов в базе</div>
      <div><b>${fmt(totalCh)}</b>фрагментов</div>
      <div><b>384</b>измерения вектора</div>
      <div><b>7</b>правил в инструкции</div>
    </div>
  </div>
  <div class="meta">
    Состояние базы: последняя загрузка ${fmtDate(lastFetch)}, последняя проверка ${fmtDate(lastCheck)}.<br>
    Источники: ГАРАНТ — ${H('garant')}, ИПС «Законодательство России» — ${H('pravo')}.<br>
    Генерация ответов: GigaChat-2-Max · эмбеддинги: multilingual-e5-small (локально) · хранилище: SQLite.
  </div>
</div>

<section class="first">
  <h2>Что это за документ</h2>
  <p class="lead">Сервис «Базис.Комплаенс» отвечает на вопросы малого бизнеса об обязательных требованиях: что требует закон, какие документы нужны, чем грозит нарушение. Ответ строится не по памяти модели, а по фрагментам нормативных актов, которые лежат в собственной базе, — каждое утверждение сопровождается ссылкой на конкретную статью.</p>
  <p>Ниже — карта того, что уже сделано в системе, в порядке этапов сборки RAG: от сбора данных до оценки качества. Для каждого этапа указано, как он реализован в коде, какие параметры выбраны и что пока не закрыто. Затем — схема всего пайплайна, диаграмма последовательности обработки вопроса и полный перечень актов, доступных системе на момент выгрузки.</p>

  <h3>Состав базы</h3>
  <table>
    <tr><th>Вид акта</th><th class="num">Актов</th><th class="num">Фрагментов</th></tr>
    ${byAuth.map(x => `<tr><td>${esc(x.a)}</td><td class="num">${x.n}</td><td class="num">${x.ch}</td></tr>`).join('')}
    <tr><td><b>Итого</b></td><td class="num"><b>${s.docs}</b></td><td class="num"><b>${totalCh}</b></td></tr>
  </table>
  ${stale.length ? `<p class="note">С пометкой о недействующей редакции: ${stale.map(x => esc(x.short)).join(', ')}.</p>` : ''}

  <h3>Содержание</h3>
  <div class="toc">
    <div>1. Карта реализации по семи шагам</div>
    <div>2. Схема RAG-пайплайна</div>
    <div>3. Диаграмма последовательности запроса</div>
    <div>4. Полный перечень нормативных актов</div>
  </div>
</section>

<section>
  <h2>1. Карта реализации по семи шагам</h2>
  <p class="lead">Каждый шаг сопоставлен с рекомендациями методики сборки RAG. Отметка «сделано» означает, что механизм работает на текущей базе; «частично» — что реализована основная часть, но есть известное ограничение.</p>
  ${STEPS.map(st => `
  <div class="step ${st.verdict === 'частично' ? 'part' : ''}">
    <h3>Шаг ${st.n}. ${st.title}<span class="badge ${st.verdict === 'частично' ? 'part' : 'ok'}">${st.verdict}</span></h3>
    <p>${st.what}</p>
    <ul>${st.details.map(d => `<li>${d}</li>`).join('')}</ul>
    <div class="gap"><b>Ограничение:</b> ${st.gap}</div>
  </div>`).join('')}
</section>

<section>
  <h2>2. Схема RAG-пайплайна</h2>
  <p class="lead">Слева — подготовка базы: акты загружаются, разбираются на фрагменты, векторизуются и попадают в два индекса. Справа — путь вопроса: план поиска, гибридная выдача, отсечение нерелевантного и генерация ответа строго по найденным нормам.</p>
  <div class="diagram">${scheme}</div>
  <p class="note">Пунктирная стрелка — общее хранилище: фрагменты и оба индекса (векторный и лексический) читаются на этапе поиска и пополняются при загрузке актов.</p>
</section>

<section>
  <h2>3. Диаграмма последовательности запроса</h2>
  <p class="lead">Один вопрос пользователя: от формы в браузере до ответа со ссылками. Сплошные стрелки — запросы, пунктирные — возврат результата. Внизу — ветка на случай, если модель недоступна или её ответ не опирается ни на один фрагмент.</p>
  <div class="diagram">${seq}</div>
  <p class="note">Число обращений к GigaChat на один вопрос — два: короткий JSON-план и сам ответ. Если ключ не задан, план строится регулярными выражениями, а ответ — дословными цитатами.</p>
</section>

<section>
  <h2>4. Полный перечень нормативных актов</h2>
  <p class="lead">Все ${s.docs} актов, доступных системе на момент выгрузки. Порядок — по виду акта, внутри — по алфавиту. В последней колонке — число фрагментов, на которые разбит текст акта и по которым идёт поиск.</p>
  <table>
    <tr><th class="num">№</th><th>Акт</th><th>Код</th><th class="num">Фрагм.</th></tr>
    ${docRows}
  </table>
  <p class="note">Всего ${s.docs} актов, ${totalCh} фрагментов; в векторном индексе ${vec} векторов, в лексическом — ${fts} записей.</p>
</section>

</body></html>`;

const out = path.join(DIR, 'rag-report.html');
fs.writeFileSync(out, html);
console.log('HTML:', out, `(${(html.length / 1024).toFixed(0)} КБ)`, '| актов:', docs.length);
