// Локальные эмбеддинги (multilingual-e5-small, ONNX, CPU). Данные никуда не отправляются.
import { cfg } from './config.js';

let pipe = null, loading = null;
export const EMB_DIM = 384;

async function load() {
  if (pipe) return pipe;
  loading ??= (async () => {
    const tf = await import('@huggingface/transformers');
    tf.env.cacheDir = cfg.hfCache;
    tf.env.allowLocalModels = false;
    pipe = await tf.pipeline('feature-extraction', cfg.embedModel, { dtype: 'q8' });
    return pipe;
  })();
  return loading;
}

// kind: 'query' — вопрос пользователя, 'passage' — фрагмент документа (так обучена модель e5)
export async function embed(texts, kind = 'passage', { batch = 16, onProgress } = {}) {
  const p = await load(); const out = [];
  for (let i = 0; i < texts.length; i += batch) {
    const part = texts.slice(i, i + batch).map(t => `${kind}: ${t.slice(0, 2000)}`);
    const r = await p(part, { pooling: 'mean', normalize: true });
    const d = r.dims[1];
    for (let j = 0; j < part.length; j++) out.push(Float32Array.from(r.data.subarray(j * d, (j + 1) * d)));
    onProgress?.(Math.min(i + batch, texts.length), texts.length);
  }
  return out;
}
export const embedOne = async (t, kind = 'query') => (await embed([t], kind))[0];
export const warmup = () => load().then(() => true);
export const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
