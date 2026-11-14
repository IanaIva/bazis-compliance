// Сравнение открытых моделей «без обучения» с локальным классификатором на задаче применимости.
// Эталон — правила каталога. Запуск: node scripts/bench-zeroshot.js [профилей=12] [nli|rerank|e5 ...]
import { cfg } from '../server/config.js';
import { CATALOG, derive, reqText } from '../server/catalog.js';
import { synthProfiles, model as clfModel, scoreEmb } from '../server/classifier.js';
import { companyState } from '../server/jev.js';
import { embed, dot } from '../server/embed.js';

const N = +(process.argv[2] || 12), only = process.argv.slice(3);
const want = k => !only.length || only.includes(k);
const profiles = synthProfiles(N, 2024);            // другой seed, чем при обучении
const describe = c => { const s = companyState(c).company;
  return `Компания в Москве. Вид деятельности: ${s.kind}. Работников: ${s.employees}. Помещение: ${s.premises}. ` +
    `Особенности: ${s.features.join('; ') || 'нет'}. Отсутствует: ${s.absent.join('; ') || 'ничего'}.`; };
const labels = profiles.map(c => { const p = derive(c); return CATALOG.map(r => r.rule(p) ? 1 : 0); });
const total = N * CATALOG.length, posShare = labels.flat().reduce((a, b) => a + b, 0) / total;
console.log(`Пар: ${total} (${N} профилей × ${CATALOG.length} текстов), применимых ${(posShare * 100).toFixed(1)}%`);

function auc(s) { s = [...s].sort((x, y) => x.p - y.p); let rank = 0, pos = 0;
  for (let i = 0; i < s.length;) { let j = i; while (j < s.length && s[j].p === s[i].p) j++; const avg = (i + j + 1) / 2; for (let k = i; k < j; k++) if (s[k].y) { rank += avg; pos++; } i = j; }
  const neg = s.length - pos; return (rank - pos * (pos + 1) / 2) / (pos * neg); }
function bestF1(s) { const ps = [...new Set(s.map(x => x.p))].sort((a, b) => a - b); let best = { f1: 0 };
  for (let i = 0; i < ps.length; i += Math.max(1, Math.floor(ps.length / 200))) { const t = ps[i]; let tp = 0, fp = 0, fn = 0;
    for (const x of s) { if (x.p >= t) x.y ? tp++ : fp++; else if (x.y) fn++; }
    const pr = tp / Math.max(1, tp + fp), rc = tp / Math.max(1, tp + fn), f1 = 2 * pr * rc / Math.max(1e-9, pr + rc); if (f1 > best.f1) best = { f1, pr, rc, t }; }
  return best; }
// среднее AUC «внутри требования»: умеет ли модель отличать компании, которых требование касается
function perReqAuc(s) { const by = new Map(); for (const x of s) (by.get(x.t) || by.set(x.t, []).get(x.t)).push(x);
  const a = [...by.values()].filter(v => v.some(x => x.y) && v.some(x => !x.y)).map(auc); return { mean: a.reduce((x, y) => x + y, 0) / a.length, n: a.length }; }
const report = (name, s, ms) => { const b = bestF1(s), pr = perReqAuc(s);
  console.log(`${name.padEnd(34)} AUC ${auc(s).toFixed(3)} | AUC по требованию ${pr.mean.toFixed(3)} (${pr.n}) | лучший F1 ${b.f1.toFixed(2)} (точн. ${b.pr.toFixed(2)}, полн. ${b.rc.toFixed(2)}) | ${(ms / total).toFixed(0)} мс/пара`); };

const tf = await import('@huggingface/transformers'); tf.env.cacheDir = cfg.hfCache; tf.env.allowLocalModels = false;
const embs = await embed(CATALOG.map(reqText), 'passage');

if (want('clf') && clfModel()) { const t0 = Date.now(), s = [];
  profiles.forEach((c, i) => { const p = derive(c); CATALOG.forEach((r, t) => s.push({ p: scoreEmb(p, embs[t]), y: labels[i][t], t })); });
  report('Регрессия (обучена на каталоге)*', s, Date.now() - t0);
  const cv = clfModel().info.cv; console.log(`   * тексты каталога модель видела; честная оценка на невиданных требованиях: AUC ${cv.auc.toFixed(3)}, F1 ${cv.atThr.f1.toFixed(2)}`); }

if (want('e5')) { const t0 = Date.now(), s = [], q = await embed(profiles.map(describe), 'query');
  q.forEach((e, i) => CATALOG.forEach((r, t) => s.push({ p: dot(e, embs[t]), y: labels[i][t], t })));
  report('e5-small, косинус (без обучения)', s, Date.now() - t0); }

if (want('nli')) { const id = process.env.NLI_MODEL || 'Xenova/mDeBERTa-v3-base-xnli-multilingual-nli-2mil7';
  try { const z = await tf.pipeline('zero-shot-classification', id, { dtype: 'q8' }), t0 = Date.now(), s = [];
    const hyp = CATALOG.map(r => `${r.t}. ${r.d || ''}`.slice(0, 400));
    for (let i = 0; i < N; i++) { const out = await z(describe(profiles[i]), hyp, { multi_label: true, hypothesis_template: 'Эта компания обязана выполнять требование: {}' });
      const m = new Map(out.labels.map((l, k) => [l, out.scores[k]])); hyp.forEach((h, t) => s.push({ p: m.get(h), y: labels[i][t], t }));
      process.stderr.write(`\r  NLI: профиль ${i + 1}/${N}`); }
    process.stderr.write('\n'); report('NLI mDeBERTa-v3 (без обучения)', s, Date.now() - t0);
  } catch (e) { console.log('NLI: не удалось —', e.message); } }

if (want('rerank')) { const id = process.env.RERANK_MODEL || 'Xenova/bge-reranker-base';
  try { const tok = await tf.AutoTokenizer.from_pretrained(id), mdl = await tf.AutoModelForSequenceClassification.from_pretrained(id, { dtype: 'q8' }), t0 = Date.now(), s = [];
    const docs = CATALOG.map(r => reqText(r).slice(0, 900));
    for (let i = 0; i < N; i++) { const qy = describe(profiles[i]) + ' Какие обязательные требования должна выполнять эта компания?';
      for (let b = 0; b < docs.length; b += 8) { const part = docs.slice(b, b + 8), inp = tok(part.map(() => qy), { text_pair: part, padding: true, truncation: true, max_length: 512 });
        const { logits } = await mdl(inp); part.forEach((_, k) => s.push({ p: logits.data[k], y: labels[i][b + k], t: b + k })); }
      process.stderr.write(`\r  reranker: профиль ${i + 1}/${N}`); }
    process.stderr.write('\n'); report('bge-reranker-base (без обучения)', s, Date.now() - t0);
  } catch (e) { console.log('Reranker: не удалось —', e.message); } }
