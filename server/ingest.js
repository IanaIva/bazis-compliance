// Сбор базы НПА: загрузка текста акта, разбор на статьи/пункты, эмбеддинги, запись в БД.
// Используется и при первичном наполнении, и при мониторинге изменений, и при загрузке собственных документов.
import fs from 'node:fs';
import path from 'node:path';
import * as cheerio from 'cheerio';
import { cfg } from './config.js';
import * as sb from './supabase.js';
import * as kv from './kv.js';
import { chunkParagraphs, norm, sha } from './text.js';
import { embed } from './embed.js';
import { SOURCES } from './sources.js';
import * as ips from './ips.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const BASE = 'https://base.garant.ru';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const dec1251 = new TextDecoder('windows-1251');
// Вежливая загрузка: пауза между запросами, а при серии отказов работа прекращается — источник ограничивает
// частые обращения, и продолжать в этот момент бессмысленно (повторный запуск продолжит с места остановки).
const PACE = +(process.env.INGEST_PACE_MS || 1500);
let failStreak = 0;
export const sourceBlocked = () => failStreak >= 3;
const cacheFile = key => path.join(cfg.rawDir, key.replace(/[^\w.-]+/g, '_') + '.html');
const isCached = key => fs.existsSync(cacheFile(key));

async function fetchHtml(url, { cacheKey, maxAgeH = 0, tries = 2 } = {}) {
  const file = cacheKey && cacheFile(cacheKey);
  if (file && maxAgeH && fs.existsSync(file) && Date.now() - fs.statSync(file).mtimeMs < maxAgeH * 36e5) return fs.readFileSync(file, 'utf8');
  if (sourceBlocked()) throw Object.assign(new Error('источник временно ограничил доступ'), { blocked: true });
  let err;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { 'user-agent': UA, 'accept-language': 'ru' }, signal: AbortSignal.timeout(60000) });
      if (r.status === 404) throw Object.assign(new Error('404 ' + url), { fatal: true });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const buf = await r.arrayBuffer();
      const html = /1251/i.test(r.headers.get('content-type') || '') ? dec1251.decode(buf) : new TextDecoder().decode(buf);
      if (file) fs.writeFileSync(file, html);
      failStreak = 0; await sleep(PACE);
      return html;
    } catch (e) { err = e; if (e.fatal) break; await sleep(PACE * 4); }
  }
  if (!err.fatal) failStreak++;
  if (sourceBlocked()) err.blocked = true;
  throw err;
}

// Абзацы нормативного текста со страницы: без справок об изменениях и комментариев правовой системы.
function parsePage(html) {
  const $ = cheerio.load(html);
  $('.s_22, .s_9, .s_91, .garantCommentWrap, script, style').remove();
  const paras = [], seen = new Set();
  $('p.s_1, p.s_15, p.s_3, p.s_16, p.s_52, h1.s_3').each((_, el) => {
    const $el = $(el), cls = $el.attr('class') || '', id = $el.attr('id') || '';
    const text = norm($el.text()); if (!text || text === 'Утратил силу' || /^(Утратил[аи]? силу|Исключен)\b.{0,160}$/i.test(text)) return;
    const key = id || text; if (seen.has(key)) return; seen.add(key);
    const kind = /s_15/.test(cls) || /^Статья\s+[\d.]+/.test(text) && text.length < 300 ? 'art' : /s_3\b/.test(cls) ? 'h' : 'p';
    paras.push({ kind, text, id });
  });
  const title = norm($('title').text()).replace(/\s*\|\s*ГАРАНТ.*$/, '');
  return { $, paras, title };
}

function tocLinks($, g) {
  const out = [];
  $('li.glava a, li.statya a, li.razdel a, li.prilozhenie a, ul[id^=ul_num] li a').each((_, a) => {
    const href = $(a).attr('href') || '', m = new RegExp(`^/${g}/([0-9a-f]{32})/?$`).exec(href); if (!m) return;
    const li = $(a).closest('li'), cls = li.attr('class') || '', name = norm($(a).text());
    if (!out.some(x => x.hash === m[1])) out.push({ hash: m[1], name, type: /statya/.test(cls) || /^Статья\s+[\d.]+/.test(name) ? 'art' : /glava|razdel/.test(cls) || /^(Глава|Раздел)\s/.test(name) ? 'sec' : 'app' });
  });
  return out;
}

export async function resolveSource(src, log = () => {}) {
  if (src.g) return src.g;
  const cached = await sb.one(`documents?select=source_url&code=eq.${encodeURIComponent(src.code)}`);
  const m0 = cached && /garant\.ru\/(\d+)/.exec(cached.source_url); if (m0) return +m0[1];
  const html = await fetchHtml(`${BASE}/${src.find.from}/`, { cacheKey: `find_${src.find.from}`, maxAgeH: 24 * 30 });
  const $ = cheerio.load(html); let id = null;
  $('a[href]').each((_, a) => { const m = /^(?:https?:\/\/base\.garant\.ru)?\/(\d{6,10})\//.exec($(a).attr('href')); if (!id && m && +m[1] !== src.find.from && src.find.re.test($(a).text() + ' ' + ($(a).attr('title') || ''))) id = +m[1]; });
  if (!id) { // ссылка может быть оформлена без названия акта — проверяем заголовки соседних документов
    const ids = [...new Set([...html.matchAll(/href="(?:https?:\/\/base\.garant\.ru)?\/(\d{9})\//g)].map(m => +m[1]))].filter(x => x !== src.find.from).slice(0, 25);
    for (const c of ids) { try { const t = (/<title>([^<]*)/.exec(await fetchHtml(`${BASE}/${c}/`, { cacheKey: `g${c}_main`, maxAgeH: 24 * 30 })) || [])[1] || ''; if (src.find.re.test(t.replace(/&quot;/g, '"'))) { id = c; break; } } catch { /* пропуск */ } }
  }
  log(`  ${src.code}: id документа ${id ? 'найден — ' + id : 'не найден'}`);
  return id;
}

// Загрузка полного текста акта (главная страница + главы/статьи из оглавления).
export async function fetchSource(src, { maxAgeH = 0, log = () => {} } = {}) {
  if (src.ips && process.env.INGEST_SOURCE !== 'garant') {
    // официальный источник: номер документа в ИПС ищется один раз и запоминается
    let r = await kv.get('ips:' + src.code);
    if (!r) { const x = await ips.resolve(src.ips, log); if (x) { await kv.set('ips:' + src.code, r = { nd: x.nd, bpas: x.bpas, title: x.title, status: x.status }); } }
    if (r) { const d = await ips.fetchDoc(r.nd, r.bpas, { maxAgeH }); return { title: r.title, url: d.url, paras: d.paras, status: /Утратил/.test(r.status) ? 'не действует' : '', partial: false }; }
    if (!src.g && !src.find) throw new Error('акт не найден в ИПС pravo.gov.ru');
    log('  в ИПС не найден — беру из запасного источника');
  }
  const g = await resolveSource(src, log); if (!g) throw new Error('не удалось определить адрес документа');
  const url = `${BASE}/${g}/`;
  const main = parsePage(await fetchHtml(url, { cacheKey: `g${g}_main`, maxAgeH }));
  let paras = main.paras, missed = 0; const links = tocLinks(main.$, g);
  if (links.length) {
    // Идём по оглавлению по порядку. У законов текст лежит на страницах статей (страница главы — только оглавление);
    // у подзаконных актов — на страницах разделов и приложений. src.arts — перечень ключевых статей большого закона:
    // остальные статьи берутся, только если уже были скачаны раньше.
    paras = []; const seen = new Set(), hasArts = links.some(l => l.type === 'art'); let secOk = !src.only;
    const artNo = t => (/^Статья\s+([\d.]+(?:-\d+)?)/.exec(t) || [])[1]?.replace(/\.$/, '');
    const add = pg => { for (const p of pg.paras) { const k = p.id || p.text; if (seen.has(k)) continue; seen.add(k); paras.push(p); } };
    for (const l of links) {
      const key = `g${g}_${l.hash}`;
      if (l.type === 'sec') { secOk = !src.only || src.only.test(l.name); if (secOk || src.arts) paras.push({ kind: 'h', text: l.name }); if (hasArts || !secOk) continue; }
      else if (l.type === 'art') { if (src.arts ? !(src.arts.includes(artNo(l.name)) || isCached(key)) : !secOk) continue; }
      else if (src.arts || src.noApp) continue;
      try { add(parsePage(await fetchHtml(`${url}${l.hash}/`, { cacheKey: key, maxAgeH: src.arts && !src.arts.includes(artNo(l.name)) ? 1e6 : maxAgeH }))); }
      catch (e) { if (e.blocked) throw e; missed++; log(`    пропущена часть «${l.name.slice(0, 60)}»: ${e.message}`); }
    }
    if (paras.filter(p => p.kind !== 'h').length < 5) paras = main.paras;
  }
  const status = /\((документ )?(не действует|утратил силу|отменен)\)/i.test(main.title) ? 'не действует' : '';
  return { title: main.title, url, paras, status, partial: missed > 0 };
}

// Запись документа: сравнение с предыдущей версией по хэшам фрагментов, эмбеддинги только для новых фрагментов.
export async function storeDocument({ code, title, short, authority = '', url = '', origin = 'seed', paras, status = '' }, { log = () => {}, silent = false } = {}) {
  const chunks = chunkParagraphs(paras).map((c, i) => ({ ...c, pos: i, hash: sha(c.ref + '|' + c.text) }));
  if (chunks.length < 1) throw new Error('в документе не найден текст');
  const contentHash = sha(chunks.map(c => c.hash).join(''));
  const old = await sb.one(`documents?select=*&code=eq.${encodeURIComponent(code)}`);
  const now = new Date().toISOString();
  const prev = old ? await sb.select(`chunks?select=id,hash,embedding&doc_id=eq.${old.id}`) : [];
  // Ранний выход допустим, только если в базе лежит весь индекс документа. После прерванного ingest хэш текста
  // совпадает, а фрагментов может не быть — без этой проверки они не восстановятся никогда.
  if (old && old.content_hash === contentHash && prev.length === chunks.length) { await sb.update('documents', `id=eq.${old.id}`, { checked_at: now, edition_note: status }); return { id: old.id, changed: false, chunks: chunks.length, added: 0, removed: 0 }; }
  // текст тот же, восстановлен только потерянный индекс — это не смена редакции, уведомления не создаются
  if (old && old.content_hash === contentHash) silent = true;
  const prevMap = new Map(prev.map(p => [p.hash, p.embedding]));
  const fresh = chunks.filter(c => !prevMap.has(c.hash));
  log(`  ${code}: ${chunks.length} фрагментов, новых ${fresh.length} — считаю эмбеддинги`);
  const embs = await embed(fresh.map(c => `${short}. ${c.heading}\n${c.text}`), 'passage', { onProgress: (a, b) => a % 160 === 0 && log(`    ${a}/${b}`) });
  fresh.forEach((c, i) => { c.emb = embs[i]; });
  const newHashes = new Set(chunks.map(c => c.hash)), removed = prev.filter(p => !newHashes.has(p.hash));
  const valid = (/действу\S+ до (\d{1,2}) (\S+) (\d{4}) г/.exec(paras.slice(0, 40).map(p => p.text).join(' ')) || null);
  const MON = ['январ', 'феврал', 'март', 'апрел', 'ма', 'июн', 'июл', 'август', 'сентябр', 'октябр', 'ноябр', 'декабр'];
  const validUntil = valid ? (() => { const mi = MON.findIndex(m => valid[2].startsWith(m) && (m !== 'ма' || /^ма[яй]/.test(valid[2]))); return mi < 0 ? null : `${valid[3]}-${String(mi + 1).padStart(2, '0')}-${valid[1].padStart(2, '0')}`; })() : null;
  let docId = old?.id;
  if (old) {
    await sb.update('documents', `id=eq.${old.id}`, { title, short, authority, source_url: url, content_hash: contentHash, edition_note: status, valid_until: validUntil, fetched_at: now, checked_at: now, chunk_count: chunks.length });
  } else {
    const [d] = await sb.insert('documents', { code, title, short, authority, source_url: url, origin, content_hash: contentHash, edition_note: status, valid_until: validUntil, fetched_at: now, checked_at: now, chunk_count: chunks.length });
    docId = d.id;
  }
  // Фрагменты переписываются целиком, но сначала вставляются новые строки и только потом удаляются прежние.
  // Обратный порядок оставлял документ без индекса, если процесс прерывался между удалением и вставкой
  // (обрыв загрузки, рестарт сервера). Теперь в худшем случае останутся лишние строки — их уберёт следующий ingest.
  const rows = chunks.map(c => ({ doc_id: Number(docId), pos: c.pos, ref: c.ref, heading: c.heading, text: c.text, hash: c.hash,
    embedding: c.emb ? sb.vecText(c.emb) : (prevMap.get(c.hash) ?? null) }));
  for (let i = 0; i < rows.length; i += 200) await sb.insert('chunks', rows.slice(i, i + 200), { prefer: 'return=minimal' });
  for (let i = 0; i < prev.length; i += 300) await sb.remove('chunks', `id=in.(${prev.slice(i, i + 300).map(p => p.id).join(',')})`);
  if (old && !silent) await sb.insert('doc_changes', { doc_id: Number(docId), added: fresh.length, removed: removed.length,
    refs: [...new Set(fresh.map(c => c.ref).filter(Boolean))].slice(0, 30), sample: (fresh[0]?.text || '').slice(0, 600) }, { prefer: 'return=minimal' });
  const id = Number(docId);
  return { id, changed: !!old && !silent, reindexed: true, isNew: !old, chunks: chunks.length, added: fresh.length, removed: removed.length, freshChunks: fresh };
}

export async function ingestSources({ only = null, maxAgeH = 24 * 7, silent = false, log = console.log } = {}) {
  failStreak = 0;
  const res = [];
  for (const src of SOURCES) {
    if (only && !only.includes(src.code)) continue;
    try {
      log(`→ ${src.short}`);
      const doc = await fetchSource(src, { maxAgeH, log });
      if (doc.status) log(`  ! источник помечает документ как «${doc.status}»`);
      const exists = await sb.one(`documents?select=source_url&code=eq.${encodeURIComponent(src.code)}`);
      // переход на другой источник текста — не «изменение редакции»: уведомления не создаются
      const host = u => (/^https?:\/\/([^/]+)/.exec(u || '') || [])[1], wasPartial = (await kv.get('partial:' + src.code)) === true || (!!exists && host(exists.source_url) !== host(doc.url));
      if (doc.partial && exists && !wasPartial) { res.push({ code: src.code, error: 'часть страниц недоступна — оставлена прежняя версия' }); log('  ! часть страниц недоступна — оставлена прежняя версия'); continue; }
      // переход от неполной загрузки к полной и смена способа разбиения — не «изменение редакции»
      const r = await storeDocument({ code: src.code, title: doc.title, short: src.short, authority: src.authority, url: doc.url, paras: doc.paras, status: doc.status }, { log, silent: wasPartial || silent });
      await kv.set('partial:' + src.code, !!doc.partial);
      res.push({ code: src.code, ...r, status: doc.status, partial: doc.partial }); log(`  ✓ ${r.chunks} фрагментов${doc.partial ? ' (неполный текст — повторите загрузку позже)' : ''}${r.changed ? ` (изменено: +${r.added} −${r.removed})` : ''}`);
    } catch (e) {
      res.push({ code: src.code, error: e.message }); log(`  ✗ ${src.code}: ${e.message}`);
      if (e.blocked) { log('\nИсточник временно ограничил доступ. Загруженное сохранено; повторите «npm run ingest» через 1–2 часа — загрузка продолжится с этого места.'); res.blocked = true; break; }
    }
  }
  return res;
}

// ---- собственные документы: PDF, DOCX, TXT, HTML ----
export async function extractFile(file, name = file) {
  const ext = path.extname(name).toLowerCase(), buf = fs.readFileSync(file);
  let text = '';
  if (ext === '.pdf') { const { extractText, getDocumentProxy } = await import('unpdf'); const pdf = await getDocumentProxy(new Uint8Array(buf)); text = (await extractText(pdf, { mergePages: true })).text; }
  else if (ext === '.docx') { const mammoth = (await import('mammoth')).default; text = (await mammoth.extractRawText({ buffer: buf })).value; }
  else if (ext === '.html' || ext === '.htm') { const $ = cheerio.load(buf.toString('utf8')); $('script,style,nav,header,footer').remove(); text = $('body').text(); }
  else if (ext === '.txt' || ext === '.md') { text = buf.toString('utf8'); if (text.includes('�')) text = dec1251.decode(buf); }
  else throw new Error('Поддерживаются файлы PDF, DOCX, TXT, MD, HTML');
  text = norm(text.replace(/\r/g, ''));
  if (text.replace(/\s/g, '').length < 200) throw new Error('В файле не найден текст (возможно, это скан без текстового слоя)');
  // PDF отдаёт строки вёрстки — склеиваем их в абзацы, начало статьи/пункта оставляем отдельной строкой
  const lines = text.split('\n').map(s => s.trim()), paras = []; let cur = '';
  const starts = s => /^(Статья\s+[\d.]+|Глава\s+\S+|Раздел\s+\S+|\d{1,3}(\.\d{1,2}){0,2}\.\s|[а-я]\)\s|\d+\)\s)/.test(s);
  for (const l of lines) { if (!l) { if (cur) paras.push(cur); cur = ''; continue; } if (starts(l) && cur) { paras.push(cur); cur = l; } else cur += (cur ? ' ' : '') + l; }
  if (cur) paras.push(cur);
  return paras.map(t => ({ kind: /^Статья\s+[\d.]+/.test(t) && t.length < 300 ? 'art' : /^(Глава|Раздел)\s/.test(t) && t.length < 200 ? 'h' : 'p', text: t }));
}

export async function ingestFile(file, { name = path.basename(file), title, log = () => {} } = {}) {
  const paras = await extractFile(file, name);
  const base = path.basename(name, path.extname(name));
  const t = title || base.replace(/[_]+/g, ' ');
  return storeDocument({ code: 'up_' + sha(base).slice(0, 10), title: t, short: t.length > 70 ? t.slice(0, 67) + '…' : t, authority: 'Загружено пользователем', url: '', origin: 'upload', paras }, { log });
}

export async function ingestInbox({ log = console.log } = {}) {
  const res = [];
  for (const f of fs.readdirSync(cfg.inboxDir)) {
    const p = path.join(cfg.inboxDir, f); if (!fs.statSync(p).isFile() || f.startsWith('.') || /^ПРОЧТИ|^README/i.test(f)) continue;
    try { const r = await ingestFile(p, { log }); res.push({ file: f, ...r }); log(`✓ ${f}: ${r.chunks} фрагментов`); }
    catch (e) { res.push({ file: f, error: e.message }); log(`✗ ${f}: ${e.message}`); }
  }
  return res;
}
