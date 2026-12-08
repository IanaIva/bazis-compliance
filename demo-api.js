// Клиентский слой API для демо-стенда на GitHub Pages.
// Сервера здесь нет: /api/* обслуживает этот файл, действия сохраняются в localStorage.
(() => {
  const BOOT = window.__DEMO_BOOT;
  if (!BOOT) return;

  const STEPS_KEY = 'bz-demo-steps-v1';
  const NTF_KEY = 'bz-demo-ntf-v1';
  const read = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) || d; } catch { return d; } };
  const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };

  let steps = read(STEPS_KEY, {});
  let ntf = read(NTF_KEY, BOOT.ntf);

  const clone = v => JSON.parse(JSON.stringify(v));
  const respond = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
  const codeOf = url => (url.match(/\/api\/requirements\/([^/]+)/) || [])[1] || '';

  function bootstrap() {
    const b = clone(BOOT);
    for (const r of b.reqs) {
      const saved = steps[r.code];
      if (Array.isArray(saved) && saved.length === r.steps.length) {
        r.done = saved.slice();
        r.doneAll = saved.every(Boolean);
        r.status = r.doneAll ? 'done' : (r.sev === 'risk' ? 'risk' : 'open');
      }
    }
    const risk = b.reqs.filter(r => r.status === 'risk').length;
    const done = b.reqs.filter(r => r.doneAll).length;
    b.counts = { ...b.counts, risk, done };
    b.ntf = ntf;
    b.stats = { ...b.stats, catalog: BOOT.stats.catalog };
    return b;
  }

  const RULES = [
    [/огнетуш|пожар|эвакуац/, 'fire-ext'],
    [/соут|условия труда|спецоценк/, 'lab-sout'],
    [/персональн|данн(ых|ые) клиент|сайт/, 'pd-notify'],
    [/касс|чек|ккт/, 'kkt-reg'],
    [/медосмотр|санитар|уборк|журнал/, 'san-hyg-journal'],
    [/вывеск|фасад/, 'sign-board'],
    [/алкогол|лицензи/, 'alc-license'],
  ];

  function ask(q) {
    const s = String(q || '').toLowerCase();
    let r = null;
    for (const [re, code] of RULES) { if (re.test(s)) { r = BOOT.reqs.find(x => x.code === code); if (r) break; } }
    if (!r) r = BOOT.reqs.find(x => x.t.toLowerCase().split(' ').some(w => w.length > 4 && s.includes(w))) || BOOT.reqs[0];
    return {
      answer: `${r.d} Ответственность: ${r.fine || 'риск штрафа'}.`,
      route: 'ДЕМО-ОТВЕТ · БАЗА НПА',
      citations: [{ label: r.law, heading: r.s, text: r.d + (r.why ? '\n\nПочему относится к вам: ' + r.why : ''), note: r.docNote || '' }],
      req: r.code,
    };
  }

  const ROLES = [
    { id: 'owner', name: 'Собственник' }, { id: 'manager', name: 'Управляющий' },
    { id: 'hr', name: 'Кадры и охрана труда' }, { id: 'accountant', name: 'Бухгалтер' },
    { id: 'safety', name: 'Безопасность и санитария' }, { id: 'lawyer', name: 'Юрист' },
  ];

  const orig = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : String(input && input.url ? input.url : input);
    if (!url.includes('/api/')) return orig(input, init);
    const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    let body = {};
    try { body = init && init.body ? JSON.parse(init.body) : {}; } catch {}

    if (url.includes('/api/bootstrap')) return respond(bootstrap());
    if (url.includes('/api/requirements/') && url.endsWith('/steps')) {
      const code = decodeURIComponent(codeOf(url));
      const r = BOOT.reqs.find(x => x.code === code);
      if (!r) return respond({ error: 'Требование не найдено' }, 404);
      const arr = (steps[code] || r.steps.map(() => false)).slice();
      const j = Number(body.j);
      if (!Number.isInteger(j) || j < 0 || j >= arr.length) return respond({ error: 'Нет такого шага' }, 400);
      arr[j] = !!body.v;
      steps[code] = arr;
      write(STEPS_KEY, steps);
      return respond({ steps: arr });
    }
    if (url.includes('/api/requirements/') && url.endsWith('/source')) {
      const r = BOOT.reqs.find(x => x.code === decodeURIComponent(codeOf(url)));
      if (!r) return respond({ error: 'Требование не найдено' }, 404);
      return respond({ chunks: [{ ref: '', heading: r.s, text: r.d + (r.why ? '\n\nПочему относится к вашему профилю: ' + r.why : '') }] });
    }
    if (url.includes('/api/ask')) return respond(ask(body.q));
    if (url.includes('/api/notifications/settings')) {
      ntf = { ...ntf, ...body };
      write(NTF_KEY, ntf);
      return respond({ ntf });
    }
    if (url.includes('/api/notifications/read')) return respond({ ok: true });
    if (url.includes('/api/onboarding')) return respond({ ok: true });
    if (url.includes('/api/team') && method === 'GET') return respond({
      members: [{ user_id: 1, name: 'Яна', email: 'demo@bazis.local', role: 'owner' }],
      roles: ROLES, invites: [],
    });
    if (url.includes('/api/team/invites')) return respond({ ok: true, link: '#', email: body.email || '' });
    if (url.includes('/api/bank/apply')) return respond({ number: 'ДЕМО-' + String(Date.now()).slice(-6) });
    if (url.includes('/api/company')) return respond(BOOT.company);
    if (url.includes('/api/meta')) return respond({ industries: BOOT.meta.industries, roles: ROLES, periods: BOOT.meta.periods });
    if (url.includes('/api/auth/logout')) return respond({ ok: true });
    return respond({ ok: true });
  };
})();
