// Токенизация и стемминг русского текста (стеммер Портера для русского языка) — для лексического поиска BM25.
import crypto from 'node:crypto';

const V = 'аеиоуыэюя';
const RVRE = new RegExp(`^(.*?[${V}])(.*)$`);
const PERFG = /((ив|ивши|ившись|ыв|ывши|ывшись)|((?<=[ая])(в|вши|вшись)))$/;
const REFL = /(с[яь])$/;
const ADJ = /(ее|ие|ые|ое|ими|ыми|ей|ий|ый|ой|ем|им|ым|ом|его|ого|ему|ому|их|ых|ую|юю|ая|яя|ою|ею)$/;
const PART = /((ивш|ывш|ующ)|((?<=[ая])(ем|нн|вш|ющ|щ)))$/;
const VERB = /((ила|ыла|ена|ейте|уйте|ите|или|ыли|ей|уй|ил|ыл|им|ым|ен|ило|ыло|ено|ят|ует|уют|ит|ыт|ены|ить|ыть|ишь|ую|ю)|((?<=[ая])(ла|на|ете|йте|ли|й|л|ем|н|ло|но|ет|ют|ны|ть|ешь|нно)))$/;
const NOUN = /(а|ев|ов|ие|ье|е|иями|ями|ами|еи|ии|и|ией|ей|ой|ий|й|иям|ям|ием|ем|ам|ом|о|у|ах|иях|ях|ы|ь|ию|ью|ю|ия|ья|я)$/;
const DER = /[^аеиоуыэюя][аеиоуыэюя]+[^аеиоуыэюя]+[аеиоуыэюя].*(?<=о)сть?$/;
const stemCache = new Map();

export function stem(w) {
  if (w.length < 4 || !/[а-я]/.test(w)) return w;
  const c = stemCache.get(w); if (c) return c;
  const m = RVRE.exec(w); let out = w;
  if (m && m[2]) {
    let rv = m[2];
    let t = rv.replace(PERFG, '');
    if (t === rv) {
      rv = rv.replace(REFL, '');
      t = rv.replace(ADJ, '');
      if (t !== rv) rv = t.replace(PART, '');
      else { t = rv.replace(VERB, ''); rv = t !== rv ? t : rv.replace(NOUN, ''); }
    } else rv = t;
    rv = rv.replace(/и$/, '');
    if (DER.test(rv)) rv = rv.replace(/ость?$/, '');
    t = rv.replace(/ь$/, '');
    rv = t !== rv ? t : rv.replace(/ейше?$/, '').replace(/нн$/, 'н');
    out = m[1] + rv;
  }
  if (stemCache.size < 200000) stemCache.set(w, out);
  return out;
}

const STOP = new Set('и в во не что он на я с со как а то все она так его но да ты к у же вы за бы по только ее мне было вот от меня еще нет о из ему теперь когда даже ну ли если уже или ни быть был него до вас нибудь вам ведь там потом себя ничего ей может они тут где есть надо ней для мы тебя их чем была сам чтоб без будто чего раз тоже себе под будет ж тогда кто этот того потому этого какой совсем ним здесь этом один почти мой тем чтобы нее были куда зачем всех никогда можно при наконец два об другой хоть после над больше тот через эти нас про всего них какая много разве три эту моя свою этой перед иногда лучше чуть том нельзя такой им более всегда конечно всю между это также а также либо иной иных данный настоящий настоящего настоящим которые который которых которой'.split(' '));

export function tokenize(s) {
  const out = [];
  for (const m of s.toLowerCase().replace(/ё/g, 'е').matchAll(/[a-zа-я]+|\d+(?:[.\-/]\d+)*/g)) {
    const w = m[0]; if (STOP.has(w) || (w.length < 2 && !/\d/.test(w))) continue;
    out.push(stem(w));
  }
  return out;
}

export const sha = s => crypto.createHash('sha1').update(s).digest('hex');
export const norm = s => s.replace(/[   ]/g, ' ').replace(/[ \t]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

// Разбиение документа на фрагменты. На входе — последовательность абзацев {kind:'h'|'art'|'p', text}.
// Статья (art) или нумерованный пункт начинают новый фрагмент; длинные статьи режутся по абзацам с перекрытием заголовка.
export function chunkParagraphs(paras, { max = 1400, min = 250 } = {}) {
  const chunks = []; let section = '', ref = '', refEnd = '', heading = '', buf = [], len = 0;
  const flush = () => {
    if (!buf.length) return; const text = buf.join('\n');
    if (text.replace(/\s/g, '').length >= 40) chunks.push({ ref: ref + (refEnd ? '–' + refEnd : ''), heading: [section, heading].filter(Boolean).join(' · ').slice(0, 300), text });
    buf = []; len = 0; refEnd = '';
  };
  for (const p of paras) {
    const t = norm(p.text); if (!t) continue;
    if (p.kind === 'h') { if (len >= min) flush(); section = t.slice(0, 160); continue; }
    if (p.kind === 'art') { flush(); heading = t.slice(0, 220); const m = /^Статья\s+([\d.]+(?:-\d+)?)/i.exec(t); ref = m ? 'ст. ' + m[1].replace(/\.(?=-|$)/, '') : ''; buf.push(t); len += t.length; continue; }
    const pm = /^(\d{1,3}(?:\(\d+\)|\.\d{1,2}){0,2})\.\s+\S/.exec(t);
    if (pm && !/^Статья/.test(heading)) { if (len >= min) flush(); if (!buf.length) ref = 'п. ' + pm[1]; else if (ref.startsWith('п. ')) refEnd = pm[1]; }
    if (len + t.length > max && len >= min) { flush(); if (heading && /^Статья/.test(heading)) { buf.push(heading + ' (продолжение)'); len += heading.length; } }
    if (t.length > max * 1.6) { // очень длинный абзац (таблица) — режем по предложениям
      let cur = '';
      for (const s of t.split(/(?<=[.;])\s+/)) { if (cur.length + s.length > max && cur) { buf.push(cur); len += cur.length; flush(); cur = ''; } cur += (cur ? ' ' : '') + s; }
      if (cur) { buf.push(cur); len += cur.length; }
    } else { buf.push(t); len += t.length; }
  }
  flush();
  return chunks;
}
