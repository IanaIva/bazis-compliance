// Официальный источник текстов: ИПС «Законодательство России» (pravo.gov.ru) — действующая редакция акта целиком одним запросом.
// Федеральные акты — база cd00000, акты Москвы — r017700. Поиск акта по номеру и названию → внутренний номер документа (nd).
import fs from 'node:fs';
import path from 'node:path';
import * as cheerio from 'cheerio';
import { cfg } from './config.js';
import { norm } from './text.js';

const BASE = 'http://pravo.gov.ru/proxy/ips/';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';
const PACE = +(process.env.IPS_PACE_MS || 700);
const dec = new TextDecoder('windows-1251');
const sleep = ms => new Promise(r => setTimeout(r, ms));
// таблица кодировки windows-1251 для адресной строки поиска
const TO1251 = new Map(); for (let b = 128; b < 256; b++) TO1251.set(dec.decode(Uint8Array.of(b)), b);
const enc1251 = s => [...s].map(ch => { const c = ch.charCodeAt(0); if (c < 128) return /[A-Za-z0-9\-_.~]/.test(ch) ? ch : ch === ' ' ? '+' : '%' + c.toString(16).toUpperCase().padStart(2, '0');
  return '%' + (TO1251.get(ch) ?? 0x3F).toString(16).toUpperCase(); }).join('');

let last = 0;
async function get(url, { tries = 3, timeout = 120000 } = {}) {
  let err;
  for (let i = 0; i < tries; i++) {
    const wait = last + PACE - Date.now(); if (wait > 0) await sleep(wait);
    try {
      const r = await fetch(url, { headers: { 'user-agent': UA, 'accept-language': 'ru' }, signal: AbortSignal.timeout(timeout) }); last = Date.now();
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return dec.decode(await r.arrayBuffer());
    } catch (e) { err = e; last = Date.now(); await sleep(3000 * (i + 1)); }
  }
  throw new Error('pravo.gov.ru: ' + err.message);
}

export const bpasOf = t => t === 'ppm' || t === 'zm' ? 'r017700' : 'cd00000';
export const docUrl = (nd, bpas = 'cd00000') => `${BASE}?docbody=&nd=${nd}${bpas === 'cd00000' ? '' : '&bpa=' + bpas + '&bpas=' + bpas}`;

export async function search(query, bpas = 'cd00000') {
  const $ = cheerio.load(await get(`${BASE}?list_itself=&bpas=${bpas}&intelsearch=${enc1251(query)}&sort=-1&page=first`)), out = [];
  $('table.list_elem').each((_, el) => {
    const a = $(el).find('div.l_link a').first(), nd = (/nd=(\d+)/.exec(a.attr('href') || '') || [])[1]; if (!nd) return;
    out.push({ nd, head: norm(a.text()), name: norm($(el).find('div.l_link').parent().children('span.bold').first().text()), status: norm($(el).find('.tiny_italic_bold').first().text()) });
  });
  return out;
}

const HEAD = { fz: /^Федеральный (конституционный )?закон от/, kodeks: /^Кодекс/, zakon: /^Закон Российской Федерации от/, pp: /^Постановление Правительства Российской Федерации от/,
  post: /^Постановление Главного государственного санитарного врача/, prikaz: /^Приказ /, ppm: /^Постановление Правительства Москвы/, zm: /^Закон[^№]*Москвы/ };
const esc = s => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

// spec: { t — вид акта, n — номер, y — год, a — орган (RegExp), m — слова в названии (RegExp), q — слова для поиска }
export async function resolve(spec, log = () => {}) {
  const bpas = bpasOf(spec.t), ok = it => HEAD[spec.t].test(it.head) && (!spec.n || new RegExp(`№\\s*${esc(spec.n)}$`, 'i').test(it.head))
    && (!spec.y || new RegExp(`\\.${spec.y} №`).test(it.head)) && (!spec.a || spec.a.test(it.head)) && (!spec.m || spec.m.test(it.name + ' ' + it.head));
  for (const query of [...new Set([[spec.n, spec.q].filter(Boolean).join(' '), spec.q, spec.n && spec.y ? `${spec.n} ${spec.y}` : null, spec.n].filter(Boolean))]) {
    const items = await search(query, bpas), hit = items.filter(ok).sort((a, b) => /Утратил/.test(a.status) - /Утратил/.test(b.status))[0];
    if (hit) return { ...hit, bpas, title: `${hit.head} «${hit.name}»` };
  }
  log(`    в ИПС не найден: ${spec.t} ${spec.n || ''} ${spec.y || ''} ${spec.q || ''}`);
  return null;
}

// HTML полного текста → абзацы {kind: 'h' | 'art' | 'p', text}. Справки о редакциях (span.mark) в текст не попадают.
export function parseDoc(html) {
  const $ = cheerio.load(html), root = $('#text_content').length ? $('#text_content') : $('body');
  root.find('span.mark, span.markx, div.comment, div.fixedcomment, script, style, title, xml').remove();
  const paras = [], clean = el => norm($(el).text().replace(/\s+/g, ' '));
  root.find('p, table').each((_, el) => {
    if (el.tagName === 'table') {
      if ($(el).parents('table').length) return;
      $(el).find('tr').each((_, tr) => { const cells = $(tr).children('td,th').map((_, td) => clean(td)).get().filter(Boolean); const t = cells.join(' | '); if (t.replace(/[\s|]/g, '').length > 3) paras.push({ kind: 'p', text: t }); });
      return;
    }
    if ($(el).parents('table').length) return;
    const text = clean(el), cls = $(el).attr('class') || '';
    if (!text || /^[\d.()а-яё\-– ]{0,7}$/i.test(text) || /^\(?(Утратил[аио]? силу|Исключен[аоы]?)\b.{0,40}$/i.test(text)) return;
    const art = /^Статья\s+\d[\d.\-]*/.test(text) && text.length < 400;
    paras.push({ kind: art ? 'art' : /\b[HTC]\b/.test(cls) && text.length < 300 ? 'h' : 'p', text });
  });
  return paras;
}

export async function fetchDoc(nd, bpas = 'cd00000', { maxAgeH = 0 } = {}) {
  const file = path.join(cfg.rawDir, `ips_${nd}.html`);
  let html = maxAgeH && fs.existsSync(file) && Date.now() - fs.statSync(file).mtimeMs < maxAgeH * 36e5 ? fs.readFileSync(file, 'utf8') : null;
  if (!html) { html = await get(`${BASE}?doc_itself=&nd=${nd}&fulltext=1${bpas === 'cd00000' ? '' : '&bpa=' + bpas + '&bpas=' + bpas}`, { timeout: 240000 }); if (html.length > 2000) fs.writeFileSync(file, html); }
  const paras = parseDoc(html);
  if (paras.length < 3) throw new Error('pravo.gov.ru вернул пустой текст документа');
  return { paras, url: docUrl(nd, bpas) };
}
