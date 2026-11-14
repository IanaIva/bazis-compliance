// Клиент GigaChat API. Сертификаты НУЦ Минцифры подключаются из data/certs (скачиваются командой npm run setup).
import https from 'node:https';
import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { cfg } from './config.js';

let agent = null, token = null;
function getAgent() {
  if (agent) return agent;
  const extra = fs.existsSync(cfg.certDir) ? fs.readdirSync(cfg.certDir).filter(f => /\.(crt|pem|cer)$/i.test(f)).map(f => fs.readFileSync(path.join(cfg.certDir, f), 'utf8')) : [];
  agent = new https.Agent({ keepAlive: true, ca: [...tls.rootCertificates, ...extra], rejectUnauthorized: !cfg.gigachat.insecureTls });
  return agent;
}
function request(url, { method = 'POST', headers = {}, body, timeout = 60000 }) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method, headers, agent: getAgent(), timeout }, res => {
      const parts = []; res.on('data', d => parts.push(d));
      res.on('end', () => { const text = Buffer.concat(parts).toString('utf8'); let json = null; try { json = JSON.parse(text); } catch { /* не JSON */ } resolve({ status: res.statusCode, json, text }); });
    });
    req.on('timeout', () => req.destroy(new Error('GigaChat: превышено время ожидания')));
    req.on('error', e => reject(/SELF_SIGNED|UNABLE_TO_VERIFY|CERT/.test(e.code || '') ? new Error('GigaChat: не установлен сертификат НУЦ Минцифры — выполните npm run setup') : e));
    if (body) req.write(body); req.end();
  });
}

export const enabled = () => !!cfg.gigachat.authKey;

async function getToken() {
  if (token && token.exp - Date.now() > 60000) return token.value;
  const r = await request(cfg.gigachat.authUrl, {
    headers: { Authorization: 'Basic ' + cfg.gigachat.authKey.replace(/^Basic\s+/i, ''), RqUID: crypto.randomUUID(), 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: 'scope=' + encodeURIComponent(cfg.gigachat.scope), timeout: 20000 });
  if (r.status !== 200 || !r.json?.access_token) throw new Error(`GigaChat: авторизация не удалась (${r.status}) ${r.json?.message || r.text.slice(0, 200)}`);
  token = { value: r.json.access_token, exp: r.json.expires_at || Date.now() + 25 * 60000 };
  return token.value;
}

export async function chat(messages, { temperature = 0.1, maxTokens = 700, model = cfg.gigachat.model } = {}) {
  if (!enabled()) throw new Error('GigaChat не настроен: укажите GIGACHAT_AUTH_KEY в .env');
  for (let attempt = 0; ; attempt++) {
    const r = await request(cfg.gigachat.apiUrl + '/chat/completions', {
      headers: { Authorization: 'Bearer ' + await getToken(), 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ model, messages, temperature, max_tokens: maxTokens, repetition_penalty: 1.05 }) });
    if (r.status === 401 && attempt === 0) { token = null; continue; }
    if (r.status !== 200) throw new Error(`GigaChat: ошибка ${r.status} ${r.json?.message || r.text.slice(0, 200)}`);
    const c = r.json.choices?.[0];
    return { text: c?.message?.content?.trim() || '', finish: c?.finish_reason, usage: r.json.usage, model: r.json.model };
  }
}

export async function ping() {
  if (!enabled()) return { ok: false, reason: 'ключ не задан' };
  try { await getToken(); return { ok: true, model: cfg.gigachat.model }; } catch (e) { return { ok: false, reason: e.message }; }
}
