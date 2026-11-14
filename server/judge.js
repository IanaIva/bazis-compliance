// GigaChat в роли «судьи» (ответ — короткий JSON, без рассуждений) для задач, где локальная модель слаба на свободном тексте:
// (1) к какому пункту чек-листа относится вопрос; (2) какие новые публикации меняют обязанности компании.
// Применимость требований каталога по-прежнему решают правила, уверенность даёт локальный классификатор.
import { cfg } from './config.js';
import * as giga from './gigachat.js';
import { INDUSTRIES, FLAGS, derive } from './catalog.js';

export const enabled = () => giga.enabled() && process.env.GIGACHAT_JUDGE !== '0';
export const usage = { calls: 0, tokens: 0, errors: 0, lastError: null };
const SYS = 'Ты — классификатор. Отвечай только JSON в заданном формате, без пояснений и без markdown.';

export async function askJson(prompt, { maxTokens = 60, chat = giga.chat } = {}) {
  try {
    const r = await chat([{ role: 'system', content: SYS }, { role: 'user', content: prompt }], { temperature: 0.01, maxTokens, model: cfg.gigachat.judgeModel });
    usage.calls++; usage.tokens += r.usage?.total_tokens || 0;
    const m = r.text.replace(/```(?:json)?/g, '').match(/[\[{][\s\S]*[\]}]/);
    return m ? JSON.parse(m[0]) : null;
  } catch (e) { usage.errors++; usage.lastError = e.message; throw e; }
}

// Профиль без названия и ИНН — только признаки, влияющие на требования
export function describe(c) {
  const p = derive(c);
  return `${INDUSTRIES.find(i => i.id === c.industry)?.name || c.industry}${c.okved ? ' (ОКВЭД ' + c.okved + ')' : ''}, Москва; работников: ${+c.employees || 0}; `
    + `помещение: ${c.premises === 'none' ? 'нет' : `${c.premises === 'own' ? 'собственное' : 'арендованное'}, ${c.area} м²`}; `
    + `особенности: ${FLAGS.filter(f => p[f.id]).map(f => f.name.toLowerCase()).join(', ') || 'нет'}`;
}

// reqs — требования чек-листа компании. Возвращает { code | null, onTopic: true | false | null }
export async function routeQuestion(question, reqs, opts) {
  const list = reqs.map((r, i) => `${i + 1}. ${r.s}: ${r.t}`).join('\n');
  const a = await askJson(`Вопрос владельца бизнеса: «${question.slice(0, 500)}»\n\nТребования из чек-листа компании:\n${list}\n\n`
    + 'Определи:\n1) n — номер одного требования из списка, о котором этот вопрос (включая вопросы о штрафе, сроках и документах по нему); 0 — если вопрос не про требования из списка;\n'
    + '2) on_topic — true, если вопрос об обязанностях бизнеса, требованиях закона, проверках, штрафах или документах компании; false — если вопрос бытовой или посторонний.\n'
    + 'Формат ответа: {"n": 0, "on_topic": true}', opts);
  const n = +a?.n, r = Number.isInteger(n) && n >= 1 && n <= reqs.length ? reqs[n - 1] : null;
  return { code: r ? r.code : null, onTopic: typeof a?.on_topic === 'boolean' ? a.on_topic : null };
}

// pubs — [{ title, ... }]. Возвращает отобранные публикации с пояснением: [{ f, why }]
export async function pickPublications(company, pubs, opts) {
  if (!pubs.length) return [];
  const list = pubs.map((f, i) => `${i + 1}. ${f.title.slice(0, 320)}`).join('\n');
  const a = await askJson(`Компания (малый бизнес): ${describe(company)}.\n\nНовые нормативные акты, опубликованные на официальном портале:\n${list}\n\n`
    + 'Выбери только те акты, которые меняют обязанности или обязательные требования именно для такой компании. '
    + 'Не выбирай акты о других отраслях, о бюджетной сфере и органах власти, кадровые, наградные, организационные, о международных договорах; не выбирай при сомнении.\n'
    + 'Формат ответа — массив: [{"n": номер акта, "why": "одна короткая фраза: что меняется для компании"}]. Если таких актов нет — [].', { maxTokens: 500, ...opts });
  if (!Array.isArray(a)) return [];
  const seen = new Set();
  return a.filter(x => Number.isInteger(+x?.n) && +x.n >= 1 && +x.n <= pubs.length && !seen.has(+x.n) && seen.add(+x.n)).map(x => ({ f: pubs[+x.n - 1], why: String(x.why || '').slice(0, 240) }));
}
