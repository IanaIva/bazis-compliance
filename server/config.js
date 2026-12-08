import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
try { process.loadEnvFile(path.join(ROOT, '.env')); } catch { /* .env необязателен */ }

const env = process.env;
const dataDir = path.resolve(ROOT, env.DATA_DIR || 'data');
for (const d of ['', 'raw', 'inbox', 'uploads', 'model', 'certs', 'hf-cache']) fs.mkdirSync(path.join(dataDir, d), { recursive: true });

export const cfg = {
  port: +(env.PORT || 3000),
  dataDir,
  dbPath: path.join(dataDir, 'app.db'),
  rawDir: path.join(dataDir, 'raw'),
  inboxDir: path.join(dataDir, 'inbox'),
  uploadDir: path.join(dataDir, 'uploads'),
  modelPath: path.join(dataDir, 'model', 'classifier.json'),
  certDir: path.join(dataDir, 'certs'),
  hfCache: path.resolve(ROOT, env.HF_CACHE_DIR || path.join(dataDir, 'hf-cache')),
  embedModel: env.EMBED_MODEL || 'Xenova/multilingual-e5-small',
  adminEmail: (env.ADMIN_EMAIL || '').toLowerCase(),
  publicUrl: env.PUBLIC_URL || `http://localhost:${env.PORT || 3000}`,
  gigachat: {
    authKey: env.GIGACHAT_AUTH_KEY || '',
    scope: env.GIGACHAT_SCOPE || 'GIGACHAT_API_PERS',
    model: env.GIGACHAT_MODEL || 'GigaChat-2',
    judgeModel: env.GIGACHAT_JUDGE_MODEL || env.GIGACHAT_MODEL || 'GigaChat-2',
    authUrl: env.GIGACHAT_AUTH_URL || 'https://ngw.devices.sberbank.ru:9443/api/v2/oauth',
    apiUrl: env.GIGACHAT_API_URL || 'https://gigachat.devices.sberbank.ru/api/v1',
    insecureTls: env.GIGACHAT_INSECURE_TLS === '1',
  },
  jev: { key: env.JEV_API_KEY || '', url: env.JEV_API_URL || 'https://api.typesafe.ai/v1/systemone', model: env.JEV_MODEL || 'jev-latest' },
  supabase: { url: (env.SUPABASE_URL || '').replace(/\/+$/, ''), key: env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY || '' },
  smtp: env.SMTP_HOST ? {
    host: env.SMTP_HOST, port: +(env.SMTP_PORT || 465), secure: env.SMTP_SECURE !== '0',
    auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS || '' } : undefined,
    from: env.SMTP_FROM || env.SMTP_USER,
  } : null,
  telegramToken: env.TELEGRAM_BOT_TOKEN || '',
  dadataToken: env.DADATA_TOKEN || '',
  dadataDailyLimit: +(env.DADATA_DAILY_LIMIT || 9000),
  dadataTtlDays: +(env.DADATA_TTL_DAYS || 30),
  inviteTtlDays: +(env.INVITE_TTL_DAYS || 7),
  monitorHours: +(env.MONITOR_INTERVAL_HOURS || 24),
};
