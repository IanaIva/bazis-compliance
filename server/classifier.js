// Классификатор применимости «профиль компании × текст требования» — модель без генерации текста.
// Билинейная логистическая регрессия: logit = Σ_k a_k · (W_k · e + b_k), где a — признаки профиля, e — эмбеддинг текста нормы.
// Обучение — на парах (синтетический профиль, требование каталога) с разметкой экспертными правилами (weak supervision).
// Качество измеряется на требованиях, которых модель не видела при обучении (групповая кросс-валидация по требованиям).
import fs from 'node:fs';
import { cfg } from './config.js';
import { CATALOG, INDUSTRIES, FLAGS, derive, reqText } from './catalog.js';
import { embed, EMB_DIM } from './embed.js';

const BOOL = ['emp', 'prem', 'pub', 'food', 'retail', 'own', ...FLAGS.map(f => f.id).filter(f => f !== 'food')];
export const FEATS = ['bias', ...INDUSTRIES.map(i => 'ind:' + i.id), ...BOOL, 'n>=10', 'n>35', 'n>50', 'area>=150', 'area>=250'];
const A = FEATS.length, D = EMB_DIM + 1;

export function profileVec(p) {
  const v = new Float32Array(A); let i = 0; v[i++] = 1;
  for (const ind of INDUSTRIES) v[i++] = p.ind === ind.id ? 1 : 0;
  for (const b of BOOL) v[i++] = p[b] ? 1 : 0;
  v[i++] = p.n >= 10 ? 1 : 0; v[i++] = p.n > 35 ? 1 : 0; v[i++] = p.n > 50 ? 1 : 0; v[i++] = p.area >= 150 ? 1 : 0; v[i++] = p.area >= 250 ? 1 : 0;
  return v;
}
const sigmoid = z => 1 / (1 + Math.exp(-z));
function logit(W, a, e) {
  let z = 0;
  for (let k = 0; k < A; k++) { if (!a[k]) continue; const o = k * D; let s = W[o + D - 1]; for (let j = 0; j < EMB_DIM; j++) s += W[o + j] * e[j]; z += a[k] * s; }
  return z;
}

// детерминированный генератор — обучение воспроизводимо
function rng(seed) { let s = seed >>> 0; return () => { s = (s + 0x6D2B79F5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

export function synthProfiles(n, seed = 7) {
  const r = rng(seed), out = [], pick = a => a[Math.floor(r() * a.length)];
  for (let i = 0; i < n; i++) {
    const industry = INDUSTRIES[i % INDUSTRIES.length].id, flags = {};
    const pr = { cash: .8, pdn: .5, online: .5, signage: .6, alcohol: .25, tobacco: .12, marked: .35, food: .4, terrace: .25, ads: .5, music: .4, foreign: .15, medical: .2, hazard: .15 };
    if (industry === 'office') Object.assign(pr, { cash: .3, signage: .2, alcohol: 0, tobacco: 0, marked: .03, music: .05 });
    if (industry === 'beauty') Object.assign(pr, { alcohol: 0, tobacco: 0, medical: .4 });
    if (industry === 'retail_nonfood') Object.assign(pr, { alcohol: 0, marked: .6 });
    if (industry === 'production') Object.assign(pr, { cash: .25, signage: .25, alcohol: .03, tobacco: 0, music: .03 });
    for (const f of FLAGS) flags[f.id] = r() < pr[f.id];
    const employees = r() < .12 ? 0 : pick([1, 2, 3, 5, 8, 12, 15, 20, 30, 40, 60, 90]);
    const premises = industry === 'office' && r() < .3 ? 'none' : r() < .8 ? 'rent' : 'own';
    out.push({ industry, employees, area: premises === 'none' ? 0 : pick([20, 40, 60, 84, 120, 160, 220, 300, 450]), premises, flags });
  }
  return out;
}

function trainW(pairs, embs, { epochs = 28, lr = .35, l2 = 2e-5, seed = 1 } = {}) {
  const W = new Float32Array(A * D), r = rng(seed), idx = Uint32Array.from(pairs.keys());
  const pos = pairs.reduce((s, p) => s + p.y, 0), wPos = Math.min(4, (pairs.length - pos) / Math.max(1, pos));
  for (let ep = 0; ep < epochs; ep++) {
    for (let i = idx.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; }
    const eta = lr / (1 + ep * .15);
    for (const pi of idx) {
      const { a, t, y } = pairs[pi], e = embs[t], g = (sigmoid(logit(W, a, e)) - y) * (y ? wPos : 1) * eta;
      for (let k = 0; k < A; k++) { if (!a[k]) continue; const o = k * D, gk = g * a[k]; for (let j = 0; j < EMB_DIM; j++) W[o + j] -= gk * e[j] + eta * l2 * W[o + j]; W[o + D - 1] -= gk; }
    }
  }
  return W;
}

function metrics(scored, thr) {
  let tp = 0, fp = 0, fn = 0, tn = 0;
  for (const { p, y } of scored) { if (p >= thr) y ? tp++ : fp++; else y ? fn++ : tn++; }
  const precision = tp / Math.max(1, tp + fp), recall = tp / Math.max(1, tp + fn);
  return { thr, precision, recall, f1: 2 * precision * recall / Math.max(1e-9, precision + recall), accuracy: (tp + tn) / scored.length, tp, fp, fn, tn };
}
function auc(scored) {
  const s = [...scored].sort((x, y) => x.p - y.p); let rank = 0, pos = 0;
  for (let i = 0; i < s.length;) { let j = i; while (j < s.length && s[j].p === s[i].p) j++; const avg = (i + j + 1) / 2; for (let k = i; k < j; k++) if (s[k].y) { rank += avg; pos++; } i = j; }
  const neg = s.length - pos; return pos && neg ? (rank - pos * (pos + 1) / 2) / (pos * neg) : 0;
}

export async function train({ profiles = 480, folds = 5, log = console.log } = {}) {
  const t0 = Date.now();
  log(`Эмбеддинги ${CATALOG.length} текстов каталога…`);
  const embs = await embed(CATALOG.map(reqText), 'passage');
  const profs = synthProfiles(profiles).map(derive), vecs = profs.map(profileVec);
  const pairs = [];
  profs.forEach((p, pi) => CATALOG.forEach((r, t) => pairs.push({ a: vecs[pi], t, y: r.rule(p) ? 1 : 0 })));
  log(`Обучающих пар: ${pairs.length}, доля применимых ${(pairs.reduce((s, p) => s + p.y, 0) / pairs.length * 100).toFixed(1)}%`);
  // кросс-валидация: требование целиком попадает либо в обучение, либо в проверку
  const r = rng(11), foldOf = CATALOG.map(() => Math.floor(r() * folds)), oof = [];
  for (let f = 0; f < folds; f++) {
    const W = trainW(pairs.filter(p => foldOf[p.t] !== f), embs, { seed: f + 1 });
    for (const p of pairs) if (foldOf[p.t] === f) oof.push({ p: sigmoid(logit(W, p.a, embs[p.t])), y: p.y, t: p.t });
    log(`  фолд ${f + 1}/${folds} готов`);
  }
  // порог: максимум F1 на требованиях, не участвовавших в обучении
  let thr = .5, best = 0; for (let i = 6; i <= 18; i++) { const t = i / 20, m = metrics(oof, t); if (m.f1 > best) { best = m.f1; thr = t; } }
  const cv = { auc: auc(oof), at05: metrics(oof, .5), atThr: metrics(oof, thr), pairs: oof.length, requirements: CATALOG.length, profiles, folds };
  const W = trainW(pairs, embs, { seed: 99 });
  const fit = metrics(pairs.map(p => ({ p: sigmoid(logit(W, p.a, embs[p.t])), y: p.y })), .5);
  const model = { version: 1, trainedAt: new Date().toISOString(), embedModel: cfg.embedModel, feats: FEATS, threshold: thr, cv, fit,
    W: Buffer.from(W.buffer).toString('base64'), codes: CATALOG.map(c => c.code), embs: Buffer.from(Float32Array.from(embs.flatMap(e => [...e])).buffer).toString('base64') };
  fs.writeFileSync(cfg.modelPath, JSON.stringify(model));
  loaded = null;
  log(`Готово за ${((Date.now() - t0) / 1000).toFixed(1)} с. ROC-AUC на новых требованиях ${cv.auc.toFixed(3)}; при пороге ${thr}: точность ${cv.atThr.precision.toFixed(2)}, полнота ${cv.atThr.recall.toFixed(2)}; на обучающих парах accuracy ${fit.accuracy.toFixed(3)}`);
  return { threshold: thr, cv, fit };
}

let loaded = null;
export function model() {
  if (loaded) return loaded;
  if (!fs.existsSync(cfg.modelPath)) return null;
  const m = JSON.parse(fs.readFileSync(cfg.modelPath, 'utf8'));
  if (m.feats.join() !== FEATS.join()) return null;
  const buf = b64 => { const b = Buffer.from(b64, 'base64'); return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4); };
  const E = buf(m.embs), embByCode = new Map(m.codes.map((c, i) => [c, E.subarray(i * EMB_DIM, (i + 1) * EMB_DIM)]));
  loaded = { ...m, W: buf(m.W), embByCode, info: { trainedAt: m.trainedAt, threshold: m.threshold, cv: m.cv, fit: m.fit } };
  return loaded;
}

// Вероятность применимости произвольного текста (по его эмбеддингу) к профилю
export function scoreEmb(profile, emb) { const m = model(); return m ? sigmoid(logit(m.W, profileVec(profile), emb)) : null; }

// Перечень для компании: правило решает для требований каталога, модель даёт уверенность и оценивает тексты без правил.
export function applicability(company) {
  const p = derive(company), m = model(), a = profileVec(p), out = [];
  for (const r of CATALOG) {
    const e = m?.embByCode.get(r.code), prob = e ? sigmoid(logit(m.W, a, e)) : null;
    out.push({ r, rule: !!r.rule(p), p: prob });
  }
  return { profile: p, items: out, threshold: m?.threshold ?? .5 };
}
