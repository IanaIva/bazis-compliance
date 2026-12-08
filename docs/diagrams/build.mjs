// Источники Mermaid-диаграмм для презентации: пишет .md (для правки и вставки)
// и HTML-страницы для отрисовки в PNG через headless Chrome.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));

const PREP = `flowchart LR
  M["Мониторинг редакций<br/>раз в сутки"] -.-> B
  A["Источники<br/>ГАРАНТ · pravo.gov.ru<br/>свои PDF и DOCX"] --> B["Загрузка<br/>кэш, пауза между запросами"]
  B --> C["Очистка текста<br/>только нормы: без справок<br/>и комментариев"]
  C --> D{"Редакция<br/>изменилась?"}
  D -->|"нет"| E["Обновлена только<br/>дата проверки"]
  D -->|"да"| F["Разбиение на статьи<br/>и пункты, до 1400 знаков"]
  F --> G["Векторизация<br/>e5-small, 384 числа"]
  F --> H["Текстовый индекс<br/>поиск по словам, BM25"]
  G --> I[("Векторный индекс<br/>поиск по смыслу")]
  I --> J[("База фрагментов<br/>SQLite")]
  H --> J
  E -.-> J

  classDef src fill:#eef6ef,stroke:#6f9a76,color:#1f2d3d
  classDef db fill:#fff7ed,stroke:#d08a3c,color:#1f2d3d
  class A src
  class I,J db`;

const RAG = `flowchart TD
  Q["Вопрос пользователя"] --> X["Расширение синонимами<br/>ККТ → касса, СОУТ → спецоценка"]
  X --> P["План поиска<br/>GigaChat: в каких актах искать<br/>и какими словами"]
  X --> V["Вектор вопроса"]
  P --> S1["Поиск по смыслу<br/>топ-40 фрагментов"]
  V --> S1
  P --> S2["Поиск по словам<br/>BM25"]
  P --> S3["Точная статья<br/>если она названа в вопросе"]
  S1 --> R["Слияние результатов<br/>RRF: чем выше в обоих списках,<br/>тем выше итог"]
  S2 --> R
  S3 --> R
  R --> T{"Лучший фрагмент<br/>близок к вопросу?"}
  T -->|"нет, ближе 0,82"| N["Честный ответ:<br/>в базе НПА этого нет"]
  T -->|"да"| C["Контекст 6–10 фрагментов<br/>акт, статья, текст нормы"]
  C --> G["GigaChat-2-Max<br/>отвечает только по фрагментам,<br/>со ссылками [n]"]
  G --> CH{"Каждая мысль<br/>опирается на фрагмент?"}
  CH -->|"да"| A["Ответ со ссылками<br/>на конкретные статьи"]
  CH -->|"нет"| Z["Дословные цитаты норм<br/>без пересказа"]
  N --> OUT["Ответ пользователю"]
  A --> OUT
  Z --> OUT

  classDef ok fill:#eef6ef,stroke:#6f9a76,color:#1f2d3d
  classDef warn fill:#fff7ed,stroke:#d08a3c,color:#1f2d3d
  class A ok
  class N,Z warn`;

const SEQ = `sequenceDiagram
  autonumber
  actor U as Пользователь
  participant W as Веб-интерфейс
  participant S as Сервер сервиса
  participant P as Планировщик поиска
  participant DB as База НПА
  participant G as GigaChat

  U->>W: задаёт вопрос о требованиях к бизнесу
  W->>S: вопрос + профиль компании
  activate S
  S->>P: к какому пункту чек-листа относится вопрос
  activate P
  P->>G: короткий JSON-план поиска
  G-->>P: в каких актах искать и какими словами
  deactivate P
  P-->>S: план: акты, формулировки, «о штрафе?»
  S->>DB: поиск по смыслу + по словам + точная статья
  DB-->>S: 6–10 фрагментов норм с указанием статьи
  S->>G: фрагменты + правила ответа
  G-->>S: ответ с номерами фрагментов
  Note over S: проверка: каждая мысль<br/>должна ссылаться на фрагмент
  alt модель доступна и ссылки есть
    S-->>W: ответ со ссылками на статьи
  else модель недоступна или ссылок нет
    S-->>W: дословные цитаты норм
  end
  deactivate S
  W-->>U: ответ и источники`;

const MAP = `flowchart LR
  R["Базис.Комплаенс<br/>RAG по базе НПА<br/>134 акта · 27 580 фрагментов"]

  R --> S1["1. Сбор и подготовка<br/>данных"]
  R --> S2["2. Разбиение<br/>на чанки"]
  R --> S3["3. Векторизация"]
  R --> S4["4. Индекс<br/>и хранение"]
  R --> S5["5. Retriever"]
  R --> S6["6. Генерация<br/>ответа"]
  R --> S7["7. Оценка качества<br/>частично"]

  S1 --> D1["ГАРАНТ 37 · pravo.gov.ru 97<br/>очистка HTML, дедуп по хэшам<br/>метаданные, мониторинг редакций"]
  S2 --> D2["по статьям и пунктам<br/>до 1400 знаков<br/>заголовок в каждом фрагменте"]
  S3 --> D3["multilingual-e5-small<br/>384 измерения, локально<br/>query: / passage:"]
  S4 --> D4["SQLite + sqlite-vec + FTS5<br/>пересборка при расхождении<br/>точечное обновление"]
  S5 --> D5["гибрид: вектор + BM25<br/>план поиска, RRF, порог 0,82<br/>синонимы, точная статья"]
  S6 --> D6["GigaChat-2-Max, 7 правил<br/>SGR: evidence → cite → answer<br/>проверка ссылок, цитатный фолбэк"]
  S7 --> D7["eval-rag, eval-answer, eval-route<br/>контрольные вопросы<br/>порог подобран на них"]

  D1 -.-> L1["нет OCR сканов"]
  D2 -.-> L2["нет перекрытия чанков"]
  D3 -.-> L3["MTEB не прогонялся"]
  D4 -.-> L4["один процесс,<br/>без шардирования"]
  D5 -.-> L5["нет кроссэнкодера-<br/>реранкера"]
  D6 -.-> L6["без модели —<br/>только цитаты"]
  D7 -.-> L7["нет recall@k / MRR<br/>и прогона в CI"]

  classDef ok fill:#eef6ef,stroke:#6f9a76,color:#1f2d3d
  classDef root fill:#f4f7fa,stroke:#5b6b7d,color:#1f2d3d,stroke-width:2px
  classDef part fill:#fff7ed,stroke:#d08a3c,color:#8a4b06
  classDef limit fill:#fff,stroke:#d08a3c,color:#8a4b06,stroke-dasharray:4 3
  class R root
  class S1,S2,S3,S4,S5,S6,D1,D2,D3,D4,D5,D6 ok
  class S7,D7 part
  class L1,L2,L3,L4,L5,L6,L7 limit`;

const DIA = [
  ['01-preparation', 'Как собирается база нормативных актов', PREP, 'Подготовка базы: акты загружаются, проверяются на новую редакцию, разбиваются на статьи и пункты и попадают в два индекса — векторный и текстовый.'],
  ['02-rag', 'Как система находит норму и отвечает', RAG, 'Путь вопроса: план поиска, гибридная выдача (смысл + слова + точная статья), отсечение нерелевантного и ответ строго по найденным нормам.'],
  ['03-sequence', 'Как пользователь задаёт вопрос и получает ответ', SEQ, 'Один вопрос от формы до ответа: два обращения к GigaChat — короткий план и сам ответ; при сбое модели сервис переходит к дословным цитатам.'],
  ['04-implementation-map', 'Карта реализации: семь шагов RAG', MAP, 'Зелёный — шаг закрыт и работает на текущей базе, оранжевый — реализован частично, пунктирный блок — известное ограничение, о котором стоит говорить заранее.'],
];

const md = `# Mermaid-диаграммы «Базис.Комплаенс»

Три диаграммы для презентации: подготовка базы, схема RAG и последовательность вызова.
Код вставляется в [Mermaid Live](https://mermaid.live), Mermaid-плагин PowerPoint/Confluence или draw.io.

${DIA.map(([, title, src, note], i) => `## ${i + 1}. ${title}

${note}

\`\`\`mermaid
${src}
\`\`\`
`).join('\n')}
`;

fs.writeFileSync(path.join(DIR, 'rag-diagrams.md'), md);

for (const [file, title, src, note] of DIA) {
  const html = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>${title}</title>
<style>
  body { margin: 0; padding: 28px 32px; background: #fff; font-family: "Segoe UI", Arial, sans-serif; }
  .cap { font-size: 22px; font-weight: 700; color: #1f2d3d; margin: 0 0 4px; }
  .sub { font-size: 14px; color: #5b6b7d; margin: 0 0 18px; max-width: 1200px; }
  .mermaid { text-align: center; }
</style></head><body>
<div class="cap">${title}</div>
<div class="sub">${note}</div>
<pre class="mermaid">${src}</pre>
<script type="module">
  import mermaid from 'https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs';
  mermaid.initialize({ startOnLoad: true, theme: 'base', securityLevel: 'loose',
    fontFamily: 'Segoe UI, Arial, sans-serif',
    themeVariables: { fontSize: '15px', primaryColor: '#f4f7fa', primaryBorderColor: '#c3ced9',
      primaryTextColor: '#1f2d3d', lineColor: '#5b6b7d', secondaryColor: '#eef6ef',
      tertiaryColor: '#fff7ed', actorBkg: '#eef6ef', actorBorder: '#6f9a76',
      noteBkgColor: '#fff7ed', noteBorderColor: '#d08a3c' } });
</script>
</body></html>`;
  fs.writeFileSync(path.join(DIR, file + '.html'), html);
}

console.log('готово:', DIA.map(([f]) => f).join(', '), '| md: rag-diagrams.md');
