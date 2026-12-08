// Классификатор применимости «профиль компании × текст требования».
// Два уровня. Первый — билинейная семантическая модель: признаки профиля × эмбеддинг текста нормы.
// Второй — логистический мета-классификатор на инженерных признаках (ОКВЭД, ОПФ, возраст, размер)
// и взаимодействиях «отрасль × особенность». Обучение — на экспертных правилах каталога (weak supervision),
// проверка — групповая кросс-валидация по требованиям, чтобы модель не видела текст нормы при обучении.
import fs from 'node:fs';
import { cfg } from './config.js';
import { CATALOG, INDUSTRIES, FLAGS, derive, reqText } from './catalog.js';
import { embed, EMB_DIM } from './embed.js';

// ---------- признаки профиля ----------
const OKVC = ['10','11','13','14','15','16','17','18','19','20','22','23','24','25','26','27','28','29','30','31','32','33',
  '41','42','43','45','46','47','49','50','51','52','53','55','56','58','59','60','61','62','63','64','65','66',
  '68','69','70','71','72','73','74','75','77','78','79','80','81','82','85','86','87','88','90','91','93','95','96'];
const IX_FLAGS = ['alcohol', 'tobacco', 'medical', 'food', 'terrace', 'marked', 'hazard', 'foreign'];

export const FEATS = [
  'bias',
  ...INDUSTRIES.map(i => 'ind:' + i.id),
  ...OKVC.map(c => 'okvc:' + c),
  'lf:ip', 'lf:ooo', 'lf:ao', 'lf:other',
  'age:new', 'age:young', 'age:old', 'age:none',
  'emp:0', 'emp:1-5', 'emp:6-15', 'emp:16-35', 'emp:36-50', 'emp:51-100', 'emp:100+',
  'area:0', 'area:lt50', 'area:50-150', 'area:150-250', 'area:250+',
  'prem:rent', 'prem:own', 'prem:none',
  ...FLAGS.map(f => 'flag:' + f.id),
  'extra:okved',
];
export const INTER = INDUSTRIES.flatMap(i => IX_FLAGS.map(f => `ix:${i.id}:${f}`));
export const META_FEATS = ['z1', ...FEATS, ...INTER];

// Значение именованного признака. Неизвестное имя даёт 0 — так старая модель остаётся совместимой.
export function featValue(name, p) {
  if (name === 'bias') return 1;
  if (name.startsWith('ind:')) return p.ind === name.slice(4) ? 1 : 0;
  if (name.startsWith('okvc:')) return p.okvedClass === name.slice(5) ? 1 : 0;
  if (name.startsWith('lf:')) return p.legalForm === name.slice(3) ? 1 : 0;
  if (name.startsWith('flag:')) return p[name.slice(5)] ? 1 : 0;
  if (name.startsWith('age:')) {
    const k = name.slice(4), a = p.ageYears;
    if (a == null) return k === 'none' ? 1 : 0;
    return k === 'new' ? (a < 1 ? 1 : 0) : k === 'young' ? (a >= 1 && a < 3 ? 1 : 0) : k === 'old' ? (a >= 3 ? 1 : 0) : 0;
  }
  if (name.startsWith('emp:')) {
    const n = p.n ?? 0, k = name.slice(4);
    return k === '0' ? (n === 0 ? 1 : 0) : k === '1-5' ? (n >= 1 && n <= 5 ? 1 : 0) : k === '6-15' ? (n >= 6 && n <= 15 ? 1 : 0)
      : k === '16-35' ? (n >= 16 && n <= 35 ? 1 : 0) : k === '36-50' ? (n >= 36 && n <= 50 ? 1 : 0)
      : k === '51-100' ? (n >= 51 && n <= 100 ? 1 : 0) : k === '100+' ? (n > 100 ? 1 : 0) : 0;
  }
  if (name.startsWith('area:')) {
    const a = p.area ?? 0, k = name.slice(5);
    return k === '0' ? (a === 0 ? 1 : 0) : k === 'lt50' ? (a > 0 && a < 50 ? 1 : 0) : k === '50-150' ? (a >= 50 && a < 150 ? 1 : 0)
      : k === '150-250' ? (a >= 150 && a < 250 ? 1 : 0) : k === '250+' ? (a >= 250 ? 1 : 0) : 0;
  }
  if (name.startsWith('prem:')) {
    const k = name.slice(5);
    return k === 'rent' ? (p.prem && !p.own ? 1 : 0) : k === 'own' ? (p.own ? 1 : 0) : k === 'none' ? (!p.prem ? 1 : 0) : 0;
  }
  if (name === 'extra:okved') return p.okvedExtra > 0 ? 1 : 0;
  return p[name] ? 1 : 0; // старые имена: emp, prem, pub, food, retail…
}

// A — число признаков; берётся из модели, а не из текущего FEATS.
export function profileVec(p, feats = FEATS) {
  const v = new Float32Array(feats.length);
  for (let i = 0; i < feats.length; i++) v[i] = featValue(feats[i], p);
  return v;
}

export function metaVec(p, a, z1) {
  const v = new Float32Array(META_FEATS.length); v[0] = z1;
  for (let i = 0; i < FEATS.length; i++) v[i + 1] = a[i] || 0;
  const base = 1 + FEATS.length;
  for (let j = 0; j < INTER.length; j++) { const parts = INTER[j].split(':'); v[base + j] = p.ind === parts[1] && p[parts[2]] ? 1 : 0; }
  return v;
}

const sigmoid = z => 1 / (1 + Math.exp(-z));
const dot = (w, v) => { let s = 0; for (let i = 0; i < v.length; i++) if (v[i]) s += w[i] * v[i]; return s; };

function logit(W, a, e, A) {
  const D = EMB_DIM + 1; let z = 0;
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
    const ip = r() < .35, legal_form = ip ? 'Индивидуальный предприниматель' : r() < .85 ? 'Общество с ограниченной ответственностью' : 'Акционерное общество';
    const years = pick([0, .5, 1, 2, 4, 7, 12]);
    const ind = INDUSTRIES.find(x => x.id === industry);
    out.push({
      industry, employees, area: premises === 'none' ? 0 : pick([20, 40, 60, 84, 120, 160, 220, 300, 450]), premises, flags,
      legal_form, registered_at: new Date(Date.now() - years * 3.15576e10).toISOString().slice(0, 10),
      okved: (ind?.okved[0] || '62') + (r() < .6 ? '' : '.' + String(1 + Math.floor(r() * 9)).padStart(2, '0')),
      okved_extra: r() < .3 ? ['47.11', '62.01'] : [], inn: ip ? '123456789012' : '1234567890',
    });
  }
  return out;
}

function trainW(pairs, embs, { A, epochs = 22, lr = .35, l2 = 2e-5, seed = 1 } = {}) {
  const D = EMB_DIM + 1, W = new Float32Array(A * D), r = rng(seed), idx = Uint32Array.from(pairs.keys());
  const pos = pairs.reduce((s, p) => s + p.y, 0), wPos = Math.min(4, (pairs.length - pos) / Math.max(1, pos));
  for (let ep = 0; ep < epochs; ep++) {
    for (let i = idx.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; }
    const eta = lr / (1 + ep * .15);
    for (const pi of idx) {
      const { a, t, y } = pairs[pi], e = embs[t], g = (sigmoid(logit(W, a, e, A)) - y) * (y ? wPos : 1) * eta;
      for (let k = 0; k < A; k++) { if (!a[k]) continue; const o = k * D, gk = g * a[k]; for (let j = 0; j < EMB_DIM; j++) W[o + j] -= gk * e[j] + eta * l2 * W[o + j]; W[o + D - 1] -= gk; }
    }
  }
  return W;
}

function trainMeta(rows, { epochs = 36, lr = .3, l2 = 1e-5, seed = 3 } = {}) {
  const M = META_FEATS.length, w = new Float32Array(M), r = rng(seed), idx = Uint32Array.from(rows.keys());
  const pos = rows.reduce((s, x) => s + x.y, 0), wPos = Math.min(4, (rows.length - pos) / Math.max(1, pos));
  for (let ep = 0; ep < epochs; ep++) {
    for (let i = idx.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; }
    const eta = lr / (1 + ep * .1);
    for (const ri of idx) {
      const { v, y } = rows[ri], g = (sigmoid(dot(w, v)) - y) * (y ? wPos : 1) * eta;
      for (let k = 0; k < M; k++) if (v[k]) w[k] -= g * v[k] + eta * l2 * w[k];
    }
  }
  return w;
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

export async function train({ profiles = 420, folds = 4, log = console.log } = {}) {
  const t0 = Date.now();
  log(`Эмбеддинги ${CATALOG.length} текстов каталога…`);
  const embs = await embed(CATALOG.map(reqText), 'passage');
  const profs = synthProfiles(profiles).map(derive), vecs = profs.map(p => profileVec(p));
  const pairs = [];
  profs.forEach((p, pi) => CATALOG.forEach((r, t) => pairs.push({ pi, t, a: vecs[pi], y: r.rule(p) ? 1 : 0 })));
  log(`Обучающих пар: ${pairs.length}, доля применимых ${(pairs.reduce((s, x) => s + x.y, 0) / pairs.length * 100).toFixed(1)}%`);
  const r = rng(11), foldOf = CATALOG.map(() => Math.floor(r() * folds)), oof = [];
  for (let f = 0; f < folds; f++) {
    const W = trainW(pairs.filter(x => foldOf[x.t] !== f), embs, { A: FEATS.length, seed: f + 1 });
    for (const x of pairs) if (foldOf[x.t] === f) oof.push({ ...x, z1: logit(W, x.a, embs[x.t], FEATS.length) });
    log(`  уровень 1: фолд ${f + 1}/${folds} готов`);
  }
  // второй уровень проверяем той же групповой разбивкой
  const metaOf = [];
  for (let f = 0; f < folds; f++) {
    const rows = oof.filter(x => foldOf[x.t] !== f).map(x => ({ v: metaVec(profs[x.pi], x.a, x.z1), y: x.y }));
    const w = trainMeta(rows);
    for (const x of oof.filter(y => foldOf[y.t] === f)) metaOf.push({ p: sigmoid(dot(w, metaVec(profs[x.pi], x.a, x.z1))), y: x.y, t: x.t });
    log(`  уровень 2: фолд ${f + 1}/${folds} готов`);
  }
  let thr = .5, best = 0;
  for (let i = 4; i <= 18; i++) { const t = i / 20, mm = metrics(metaOf, t); if (mm.f1 > best) { best = mm.f1; thr = t; } }
  const cv = { auc: auc(metaOf), at05: metrics(metaOf, .5), atThr: metrics(metaOf, thr), pairs: metaOf.length, requirements: CATALOG.length, profiles, folds };
  // финальные модели — на всех парах
  const W = trainW(pairs, embs, { A: FEATS.length, seed: 99 });
  const zOf = x => logit(W, x.a, embs[x.t], FEATS.length);
  const metaW = trainMeta(pairs.map(x => ({ v: metaVec(profs[x.pi], x.a, zOf(x)), y: x.y })));
  const fit = metrics(pairs.map(x => ({ p: sigmoid(dot(metaW, metaVec(profs[x.pi], x.a, zOf(x)))), y: x.y })), .5);
  const b64 = a => Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString('base64');
  const model = {
    schemaVersion: 2, arch: 'stacked', version: 2, trainedAt: new Date().toISOString(), embedModel: cfg.embedModel,
    feats: FEATS, metaFeats: META_FEATS, threshold: thr, cv, fit,
    W: b64(W), metaW: b64(metaW), codes: CATALOG.map(c => c.code),
    embs: b64(Float32Array.from(embs.flatMap(e => [...e]))),
  };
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
  const b = s => { const buf = Buffer.from(s, 'base64'); return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4); };
  const feats = Array.isArray(m.feats) && m.feats.length ? m.feats : FEATS;
  const E = b(m.embs), embByCode = new Map(m.codes.map((c, i) => [c, E.subarray(i * EMB_DIM, (i + 1) * EMB_DIM)]));
  loaded = {
    ...m, feats, A: feats.length, W: b(m.W), metaW: m.metaW ? b(m.metaW) : null, embByCode,
    info: { schemaVersion: m.schemaVersion || 1, arch: m.arch || 'bilinear', trainedAt: m.trainedAt, threshold: m.threshold,
      cv: m.cv, fit: m.fit, stale: feats.join() !== FEATS.join(), missing: CATALOG.filter(r => !embByCode.has(r.code)).length },
  };
  return loaded;
}

// Вероятность применимости требования к профилю (p — результат derive, emb — вектор текста нормы).
export function predict(p, emb, m = model()) {
  if (!m || !emb) return null;
  const a = profileVec(p, m.feats), z1 = logit(m.W, a, emb, m.A);
  if (!m.metaW) return sigmoid(z1);
  return sigmoid(dot(m.metaW, metaVec(p, a, z1)));
}

export function scoreEmb(profile, emb) { return predict(profile, emb); }

// Перечень для компании: правило решает для требований каталога, модель даёт уверенность и оценивает тексты без правил.
export function applicability(company) {
  const p = derive(company), m = model(), out = [];
  for (const r of CATALOG) out.push({ r, rule: !!r.rule(p), p: predict(p, m?.embByCode.get(r.code), m) });
  return { profile: p, items: out, threshold: m?.threshold ?? .5 };
}

const LBL = name => {
  if (name === 'z1') return 'совпадение с текстом нормы';
  if (name === 'bias') return 'базовый уровень';
  if (name.startsWith('ind:')) return 'отрасль: ' + (INDUSTRIES.find(i => i.id === name.slice(4))?.name || name.slice(4));
  if (name.startsWith('flag:')) return (FLAGS.find(f => f.id === name.slice(5))?.name || name.slice(5)).toLowerCase();
  if (name.startsWith('okvc:')) return 'ОКВЭД ' + name.slice(5);
  if (name.startsWith('lf:')) return 'форма: ' + ({ ip: 'ИП', ooo: 'ООО', ao: 'АО', other: 'другая' })[name.slice(3)];
  if (name.startsWith('age:')) return 'возраст компании: ' + name.slice(4);
  if (name.startsWith('emp:')) return 'сотрудников: ' + name.slice(4);
  if (name.startsWith('area:')) return 'площадь: ' + name.slice(5);
  if (name.startsWith('prem:')) return 'помещение: ' + name.slice(5);
  if (name === 'extra:okved') return 'есть дополнительные ОКВЭД';
  if (name.startsWith('ix:')) { const [, ind, f] = name.split(':'); return 'сочетание: ' + (INDUSTRIES.find(i => i.id === ind)?.name || ind) + ' + ' + (FLAGS.find(x => x.id === f)?.name || f).toLowerCase(); }
  return name;
};

// Объяснение: какие признаки профиля повлияли на уверенность (топ-3 по модулю вклада).
export function explain(profile, code) {
  const m = model(); if (!m) return null;
  const emb = m.embByCode.get(code); if (!emb) return null;
  const p = profile || {}, a = profileVec(p, m.feats), z1 = logit(m.W, a, emb, m.A);
  if (!m.metaW) return { score: sigmoid(z1), threshold: m.threshold, top: [] };
  const v = metaVec(p, a, z1), items = []; let z = 0;
  for (let i = 0; i < v.length; i++) if (v[i]) { const c = m.metaW[i] * v[i]; z += c; items.push({ key: META_FEATS[i], label: LBL(META_FEATS[i]), value: +c.toFixed(4) }); }
  items.sort((x, y) => Math.abs(y.value) - Math.abs(x.value));
  return { score: sigmoid(z), threshold: m.threshold, top: items.slice(0, 3) };
}
