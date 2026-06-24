'use strict';

/* ============================================================
   YouTube Focus — сетлисты лайв-концертов.

   Достаёт таймкоды (mm:ss / hh:mm:ss) из ОПИСАНИЯ, а если там нет —
   из КОММЕНТАРИЕВ через внутренний innertube-API (постранично, с капом),
   потому что «Top comments» хоронит старый залайканный сетлист далеко вниз
   и в DOM его без бесконечного скролла не достать. Перехват не нужен:
   тянем JSON сами, парсим на CPU, ищем коммент с максимальной плотностью
   таймкодов. Результат — панель-оглавление под плеером; клик = перемотка.

   Завёрнуто в IIFE: общая с content.js область видимости isolated-world,
   не хотим коллизий имён.
   ============================================================ */

(() => {
  const ON_MUSIC = location.hostname === 'music.youtube.com';
  const PANEL_ID = 'ytf-setlist';
  const MAX_PAGES = 15;          // потолок страниц комментов (~20 шт/стр)
  const MIN_DESC = 3;            // порог таймкодов для описания
  const MIN_COMMENT = 4;         // для комментов чуть строже — меньше ложняка
  const DENSE = 5;               // нашли коммент с таким числом → ранний выход

  // DJ-анализ глав: BPM/Key каждой главы через essentia.js в воркере.
  const DJ_CAPTURE = 15;         // сек живого звука на главу
  const DJ_LEAD = 12;            // «ml-4»: левый отступ от старта главы (пропустить mix-in); окно прижато к началу
  const DJ_TAIL = 8;             // хвостовой зазор до следующей главы
  const DJ_SR = 44100;           // essentia (RhythmExtractor2013 хардкодит 44.1к)
  const DJ_CACHE = 'ytfdj_';     // префикс ключа в storage.local

  let enabled = true;
  let theme = 'telemetry';       // 'telemetry' (белая дуга) | 'hud' (красный ретро)
  let lastVid = null;
  let runToken = 0;              // отменяет устаревший асинхронный проход при навигации
  let lastEntries = null;       // кэш для мгновенной перерисовки при смене темы
  let djEnabled = true;          // тумблер «BPM / тональность глав»
  let djData = {};               // idx → { bpm, key, scale, cam } для текущего видео
  let djBusy = false;            // одна капча за раз
  let djUnavailable = false;     // анализ упал → не долбим на каждом timeupdate

  chrome.storage.sync.get({ setlist: true, setlistTheme: 'telemetry', dj: true }, (s) => {
    enabled = s.setlist !== false;
    theme = s.setlistTheme === 'hud' ? 'hud' : 'telemetry';
    djEnabled = s.dj !== false;
    schedule();
  });
  chrome.storage.onChanged.addListener((c, area) => {
    if (area !== 'sync') return;
    if (c.setlist) { enabled = c.setlist.newValue !== false; lastVid = null; enabled ? schedule() : removePanel(); }
    if (c.setlistTheme) {
      theme = c.setlistTheme.newValue === 'hud' ? 'hud' : 'telemetry';
      if (enabled && lastEntries) renderPanel(lastEntries, lastVid);   // перерисовать без перезагрузки
    }
    if (c.dj) {
      djEnabled = c.dj.newValue !== false;
      if (enabled && lastEntries) renderPanel(lastEntries, lastVid);   // пере-навесить/снять анализ
    }
  });

  /* ---------- Разбор таймкодов --------------------------------- */
  // Таймкод = mm:ss / hh:mm:ss, опц. в скобках [..]/(..). Метка тянется до
  // « / » (медли), перевода строки, конца или следующего таймкода.
  // Покрывает «1:27 Robot Rock / 5:20 Oh Yeah», «00:02:05 | Intro»,
  // «[00:12] Artist - Track [LABEL]». Пробел — любой (вкл. nbsp).
  const TC_RE = /[\[(]?(\d{1,2}:\d{2}(?::\d{2})?)[\])]?[^\S\n]+([^\n]+?)(?=\s+\/\s+|\n|$|[\[(]?\d{1,2}:\d{2})/g;

  function toSec(tc) {
    const p = tc.split(':').map(Number);
    return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
  }
  function parseSetlist(text) {
    if (!text) return [];
    const out = [];
    let m;
    TC_RE.lastIndex = 0;
    while ((m = TC_RE.exec(text))) {
      const sec = toSec(m[1]);
      const label = m[2].trim()
        .replace(/^[\s|\-–—:·•]+/, '')        // ведущий разделитель
        .replace(/\s*\[[^\]]*\]\s*$/, '')     // хвостовой [LABEL] звукозаписи
        .replace(/\s{2,}/g, ' ');
      if (label.length >= 2 && label.length <= 90) out.push({ sec, label });
    }
    // дедуп по времени, сортировка по возрастанию
    const seen = new Set();
    return out
      .sort((a, b) => a.sec - b.sec)
      .filter((e) => (seen.has(e.sec) ? false : (seen.add(e.sec), true)));
  }
  function countTimecodes(text) {
    const m = text.match(/\d{1,2}:\d{2}(?::\d{2})?/g);
    return m ? m.length : 0;
  }

  /* ---------- Комментарии через innertube ---------------------- */
  // Вырезать сбалансированный {…}-объект из строки начиная с позиции '{'.
  function sliceBalanced(s, start) {
    if (start < 0) return null;
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < s.length; i++) {
      const c = s[i];
      if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; }
      else if (c === '"') inStr = true;
      else if (c === '{') depth++;
      else if (c === '}') { if (--depth === 0) return s.slice(start, i + 1); }
    }
    return null;
  }
  // Распарсить `var <name> = {…}` из HTML страницы.
  function extractJsonVar(html, name) {
    const i = html.indexOf(name);
    if (i < 0) return null;
    const json = sliceBalanced(html, html.indexOf('{', html.indexOf('=', i)));
    if (!json) return null;
    try { return JSON.parse(json); } catch (_) { return null; }
  }
  // Свежие данные текущего видео: грузим /watch?v=… сами (SPA не обновляет
  // инлайновый ytInitialData в DOM → брать его оттуда нельзя, будет прошлое видео).
  // Описание берём из shortDescription (полный plain-text с \n) — DOM его режет.
  async function fetchWatchData(vid) {
    let html;
    try {
      const res = await fetch(`/watch?v=${vid}`, { credentials: 'include' });
      if (!res.ok) return null;
      html = await res.text();
    } catch (_) { return null; }
    const apiKey = (html.match(/"INNERTUBE_API_KEY":"([\w-]+)"/) || [])[1] || null;
    const clientVersion = (html.match(/"INNERTUBE_CLIENT_VERSION":"([\d.]+)"/) ||
      html.match(/"clientVersion":"([\d.]+)"/) || [])[1] || '2.20240101.00.00';
    const data = extractJsonVar(html, 'ytInitialData');
    const token = data && findCommentToken(data);
    const pr = extractJsonVar(html, 'ytInitialPlayerResponse');
    const description = (pr && pr.videoDetails && pr.videoDetails.shortDescription) || '';
    return { apiKey, clientVersion, token, description };
  }
  // Токен продолжения именно секции комментариев (не «похожих» и пр.).
  function findCommentToken(root) {
    let token = null;
    (function walk(o) {
      if (token || !o || typeof o !== 'object') return;
      if (o.itemSectionRenderer && o.itemSectionRenderer.sectionIdentifier === 'comment-item-section') {
        for (const c of o.itemSectionRenderer.contents || []) {
          const t = c.continuationItemRenderer &&
            c.continuationItemRenderer.continuationEndpoint &&
            c.continuationItemRenderer.continuationEndpoint.continuationCommand &&
            c.continuationItemRenderer.continuationEndpoint.continuationCommand.token;
          if (t) { token = t; return; }
        }
      }
      if (Array.isArray(o)) { for (const x of o) walk(x); }
      else { for (const k in o) walk(o[k]); }
    })(root);
    return token;
  }
  // Тексты комментов из ответа /next. Новый формат — entity payload (полный
  // текст одной строкой), старый — contentText.runs. Берём оба.
  function commentTexts(data) {
    const out = [];
    const muts = data && data.frameworkUpdates && data.frameworkUpdates.entityBatchUpdate &&
      data.frameworkUpdates.entityBatchUpdate.mutations;
    if (Array.isArray(muts)) {
      for (const m of muts) {
        const p = m.payload && m.payload.commentEntityPayload;
        const c = p && p.properties && p.properties.content && p.properties.content.content;
        if (typeof c === 'string' && c) out.push(c);
      }
    }
    if (!out.length) { // запасной путь — старый формат
      (function walk(o) {
        if (!o || typeof o !== 'object') return;
        const runs = o.commentRenderer && o.commentRenderer.contentText && o.commentRenderer.contentText.runs;
        if (Array.isArray(runs)) out.push(runs.map((r) => r.text || '').join(''));
        if (Array.isArray(o)) { for (const x of o) walk(x); }
        else { for (const k in o) walk(o[k]); }
      })(data);
    }
    return out;
  }
  function nextToken(data) {
    let token = null;
    for (const ep of data.onResponseReceivedEndpoints || []) {
      const items = (ep.reloadContinuationItemsCommand && ep.reloadContinuationItemsCommand.continuationItems) ||
        (ep.appendContinuationItemsAction && ep.appendContinuationItemsAction.continuationItems) || [];
      for (const it of items) {
        const t = it.continuationItemRenderer && it.continuationItemRenderer.continuationEndpoint &&
          it.continuationItemRenderer.continuationEndpoint.continuationCommand &&
          it.continuationItemRenderer.continuationEndpoint.continuationCommand.token;
        if (t) token = t;
      }
    }
    return token;
  }

  async function scanComments({ apiKey, clientVersion, token }) {
    if (!apiKey || !token) return [];
    let best = [], bestN = 0, cont = token;
    for (let page = 0; page < MAX_PAGES && cont; page++) {
      let data;
      try {
        const res = await fetch(`/youtubei/v1/next?key=${apiKey}&prettyPrint=false`, {
          method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ context: { client: { clientName: 'WEB', clientVersion } }, continuation: cont }),
        });
        if (!res.ok) break;
        data = await res.json();
      } catch (_) { break; }

      for (const text of commentTexts(data)) {
        if (countTimecodes(text) <= bestN) continue;   // дешёвый отсев до полного парсинга
        const entries = parseSetlist(text);
        if (entries.length > bestN) { bestN = entries.length; best = entries; }
      }
      if (bestN >= DENSE) break;                        // нашли плотный — дальше не гребём
      cont = nextToken(data);
    }
    return best;
  }

  /* ---------- Перемотка плеера --------------------------------- */
  function videoEl() {
    return document.querySelector('video.html5-main-video') ||
      document.querySelector('.html5-video-container video') ||
      document.querySelector('video');
  }
  function seek(sec) {
    const v = videoEl();
    if (!v) return;
    v.currentTime = sec;
    if (v.paused && v.play) v.play().catch(() => {});
  }
  function fmt(sec) {
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    const mm = h ? String(m).padStart(2, '0') : String(m);
    return (h ? h + ':' : '') + mm + ':' + String(s).padStart(2, '0');
  }

  /* ---------- Цвет под обложку (привязка к палитре) ------------ */
  // Доминирующий сочный цвет обложки → ближайший «приборный» фосфор.
  // Не красим в сырой цвет (была бы каша) — снапим к набору чистых HUD-тонов.
  const ACCENT_DEFAULT = '#ff2d20';
  const PALETTE = [
    { hex: '#ff2d20', h: 6 },    // red
    { hex: '#ff9f1a', h: 36 },   // amber
    { hex: '#19ff6a', h: 146 },  // green
    { hex: '#1ad0ff', h: 193 },  // cyan
    { hex: '#3b7bff', h: 222 },  // blue
    { hex: '#b96bff', h: 270 },  // violet
    { hex: '#ff3bd0', h: 320 },  // magenta
  ];
  function rgb2hsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
    let h = 0;
    if (d) {
      if (max === r) h = ((g - b) / d) % 6;
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h *= 60; if (h < 0) h += 360;
    }
    const l = (max + min) / 2;
    const s = d ? d / (1 - Math.abs(2 * l - 1)) : 0;
    return { h, s, l };
  }
  function hueDist(a, b) { const d = Math.abs(a - b); return Math.min(d, 360 - d); }
  async function pickAccent(vid) {
    try {
      const res = await fetch(`https://i.ytimg.com/vi/${vid}/mqdefault.jpg`); // mq = без чёрных полос
      if (!res.ok) return ACCENT_DEFAULT;
      const bmp = await createImageBitmap(await res.blob());
      const N = 36;
      const cv = new OffscreenCanvas(N, N);
      const ctx = cv.getContext('2d');
      ctx.drawImage(bmp, 0, 0, N, N);
      const { data } = ctx.getImageData(0, 0, N, N);
      const votes = new Array(PALETTE.length).fill(0);
      for (let i = 0; i < data.length; i += 4) {
        const { h, s, l } = rgb2hsl(data[i], data[i + 1], data[i + 2]);
        if (s < 0.3 || l < 0.18 || l > 0.85) continue;   // мимо: серое/тёмное/выбитое
        let best = 0, bd = 999;
        for (let p = 0; p < PALETTE.length; p++) { const d = hueDist(h, PALETTE[p].h); if (d < bd) { bd = d; best = p; } }
        votes[best] += s;                                 // вес = насыщенность
      }
      let mi = 0; for (let p = 1; p < votes.length; p++) if (votes[p] > votes[mi]) mi = p;
      return votes[mi] >= 6 ? PALETTE[mi].hex : '#ffffff'; // мало сочного (ч/б обложка) → белый
    } catch (_) { return ACCENT_DEFAULT; }
  }
  async function applyAccent(panel, vid) {
    const hex = await pickAccent(vid);
    if (hex && panel.isConnected) panel.style.setProperty('--hud', hex);
  }

  /* ---------- Панель ------------------------------------------- */
  function removePanel() { const p = document.getElementById(PANEL_ID); if (p) { for (const c of ['_cleanup', '_djCleanup']) if (p[c]) try { p[c](); } catch (_) {} p.remove(); } }
  function panelHost() {
    return document.querySelector('#primary-inner #below') ||
      document.querySelector('#below') ||
      document.querySelector('#primary-inner') ||
      (document.querySelector('ytd-watch-metadata') || {}).parentElement || null;
  }
  // Диспетчер по теме.
  function renderPanel(entries, vid) {
    lastEntries = entries;
    if (theme === 'hud') renderHud(entries, vid);
    else renderTelemetry(entries, vid);
    djSetup(entries, vid, document.getElementById(PANEL_ID));
  }

  /* ---------- Тема HUD: красная лента карточек ----------------- */
  function renderHud(entries, vid) {
    removePanel();
    const host = panelHost();
    if (!host) return;

    const panel = document.createElement('div');
    panel.id = PANEL_ID;
    panel.className = 'ytf-sl-hud';

    const head = document.createElement('button');
    head.className = 'ytf-sl-head';
    head.innerHTML =
      `<span class="ytf-sl-title">Сетлист</span>` +
      `<span class="ytf-sl-count">${String(entries.length).padStart(2, '0')}</span>` +
      `<span class="ytf-sl-now"></span>` +
      `<span class="ytf-sl-caret">▾</span>`;
    const nowEl = head.querySelector('.ytf-sl-now');

    // Горизонтальная лента карточек.
    const strip = document.createElement('div');
    strip.className = 'ytf-sl-strip';
    const rows = [];
    entries.forEach((e, i) => {
      const chip = document.createElement('button');
      chip.className = 'ytf-sl-chip';
      chip.innerHTML =
        `<span class="ytf-sl-idx">${String(i + 1).padStart(2, '0')}</span>` +
        `<span class="ytf-sl-time">${fmt(e.sec)}</span>` +
        `<span class="ytf-sl-name"></span>` +
        `<span class="ytf-sl-dj"></span>` +
        `<span class="ytf-sl-prog"><b></b></span>`;
      chip.querySelector('.ytf-sl-name').textContent = e.label;
      chip.title = `${fmt(e.sec)} · ${e.label}`;
      chip.addEventListener('click', () => seek(e.sec));
      strip.appendChild(chip);
      rows.push({ sec: e.sec, label: e.label, chip, prog: chip.querySelector('.ytf-sl-prog b'), next: 0 });
    });
    rows.forEach((r, i) => { r.next = i + 1 < rows.length ? rows[i + 1].sec : Infinity; });

    // Точечное обновление BPM/Camelot в карточке (без перерисовки панели).
    // Обновляем строку i и i+1 (цвет перехода i+1 зависит от данных i).
    panel._djUpdate = (i) => {
      for (const j of [i, i + 1]) {
        const r = rows[j]; if (!r) continue;
        const el = r.chip.querySelector('.ytf-sl-dj');
        if (el) el.innerHTML = djHtml(j);
      }
    };

    head.addEventListener('click', () => panel.classList.toggle('ytf-sl-collapsed'));

    // Колесо мыши → горизонтальная прокрутка.
    strip.addEventListener('wheel', (ev) => {
      if (Math.abs(ev.deltaY) <= Math.abs(ev.deltaX)) return; // уже горизонтальный жест — не мешаем
      strip.scrollLeft += ev.deltaY;
      ev.preventDefault();
    }, { passive: false });

    panel.append(head, strip);
    host.prepend(panel);
    if (vid) applyAccent(panel, vid);   // перекрасить под обложку (по готовности)

    // Подсветка/прогресс текущего трека + автоподъезд в центр.
    const v = videoEl();
    if (v) {
      let active = null;
      const onTime = () => {
        const t = v.currentTime;
        let cur = null;
        for (const r of rows) if (t >= r.sec && t < r.next) { cur = r; break; }
        if (cur !== active) {
          if (active) { active.chip.classList.remove('ytf-sl-active'); active.chip.style.width = ''; } // сжать обратно
          if (cur) {
            cur.chip.classList.add('ytf-sl-active');           // активные стили (имя в одну строку)
            cur.chip.style.width = 'max-content';              // измерить полную ширину под название
            const full = Math.min(Math.max(cur.chip.offsetWidth, 132), 340);
            cur.chip.style.width = '132px';                    // старт анимации
            void cur.chip.offsetWidth;                         // принудительный reflow
            cur.chip.style.width = full + 'px';                // плавно расширяем
            const left = cur.chip.offsetLeft - strip.clientWidth / 2 + full / 2;
            strip.scrollTo({ left, behavior: 'smooth' });
          }
          nowEl.textContent = cur ? cur.label : '';   // имя текущей главы (видно в свёрнутом виде)
          active = cur;
        }
        if (cur) {
          const end = cur.next === Infinity ? (v.duration || cur.sec + 1) : cur.next;
          const frac = Math.max(0, Math.min(1, (t - cur.sec) / (end - cur.sec || 1)));
          cur.prog.style.width = (frac * 100).toFixed(1) + '%';
        }
      };
      v.addEventListener('timeupdate', onTime);
      onTime();   // инициализировать текущую главу сразу
      panel._cleanup = () => v.removeEventListener('timeupdate', onTime);
    }
  }

  /* ---------- Тема «Телеметрия»: белая дуга, скролл вдоль кривой ---
     Дуга неподвижна; песни текут по ней (getPointAtLength), репер NOW
     стоит на якоре = текущее время. Колесо/перетаскивание листает вдоль
     дуги, через 4с бездействия — авто-возврат к воспроизведению. */
  const SVGNS = 'http://www.w3.org/2000/svg';
  function svgEl(tag, attrs) {
    const el = document.createElementNS(SVGNS, tag);
    for (const k in attrs) el.setAttribute(k, attrs[k]);
    return el;
  }
  function renderTelemetry(entries, vid) {
    removePanel();
    const host = panelHost();
    if (!host) return;

    const panel = document.createElement('div');
    panel.id = PANEL_ID;
    panel.className = 'ytf-sl-tel';
    host.prepend(panel);

    // viewBox в реальных пикселях колонки → фикс. высота, без растяжения по ширине плеера.
    const W = Math.max(360, panel.clientWidth || 1000);
    const H = 140, PAD = 36, TOPY = 50;
    const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, width: '100%', height: String(H), class: 'ytf-tel-svg' });
    const D = `M${PAD} ${TOPY} Q${W / 2} ${H} ${W - PAD} ${TOPY}`;
    const full = svgEl('path', { d: D, class: 'ytf-tel-full', pathLength: '100' });
    const done = svgEl('path', { d: D, class: 'ytf-tel-done', pathLength: '100', 'stroke-dasharray': '45 100' });
    const gNodes = svgEl('g', {}), gNow = svgEl('g', {});
    svg.append(full, done, gNodes, gNow);
    panel.appendChild(svg);

    // BPM/Camelot текущей главы — фиксированный оверлей (на дуге per-node тесно).
    const djBox = document.createElement('div'); djBox.className = 'ytf-tel-dj'; panel.appendChild(djBox);
    let djCur = -1;
    const djShow = (i) => { djBox.innerHTML = djHtml(i); };
    // Перерисовать оверлей, если поменялась текущая глава или её предшественник (влияет на цвет перехода).
    panel._djUpdate = (i) => { if (i === djCur || i + 1 === djCur) djShow(djCur); };

    const L = full.getTotalLength();
    const ANCHOR = L * 0.45;
    const PITCH = 152;   // фикс. шаг вдоль дуги (≈ ширина ретро-карточки) — плотность как у карточек

    // Репер NOW (статичен на якоре).
    const ap = full.getPointAtLength(ANCHOR);
    gNow.append(
      svgEl('line', { x1: ap.x, y1: ap.y - 14, x2: ap.x, y2: ap.y + 14, stroke: '#fff', 'stroke-width': '1.6' }),
      svgEl('circle', { cx: ap.x, cy: ap.y, r: '5.5', fill: 'none', stroke: '#fff', 'stroke-width': '1.2' })
    );

    const TRIM = 18;
    const trim = (s) => (s.length > TRIM ? s.slice(0, TRIM - 1).replace(/\s+$/, '') + '…' : s);
    const els = entries.map((e, i) => {
      const c = svgEl('circle', {}); c.style.cursor = 'pointer';
      const nm = svgEl('text', { class: 'ytf-tel-nm', 'text-anchor': 'middle' }); nm.style.cursor = 'pointer';
      const tm = svgEl('text', { class: 'ytf-tel-tm', 'text-anchor': 'middle' }); tm.textContent = fmt(e.sec);
      const ttl = `${fmt(e.sec)} · ${e.label}`;   // полное имя — нативный тултип на ховер
      const tc = svgEl('title', {}); tc.textContent = ttl; c.appendChild(tc);
      const tn = svgEl('title', {}); tn.textContent = ttl; nm.appendChild(tn);
      const go = (ev) => { ev.stopPropagation(); manual = false; manualTs = 0; seek(e.sec); }; // петля доедет к новому времени анимацией
      c.addEventListener('click', go); nm.addEventListener('click', go);
      gNodes.append(c, nm, tm);
      return { c, nm, tm, i, above: i % 2 === 0, label: e.label.toUpperCase() };
    });

    function timeIndex(t) {
      if (!entries.length || t <= entries[0].sec) return 0;
      for (let i = 0; i < entries.length - 1; i++) {
        if (t < entries[i + 1].sec) { const span = entries[i + 1].sec - entries[i].sec || 1; return i + (t - entries[i].sec) / span; }
      }
      return entries.length - 1;
    }
    const clampN = (x) => Math.max(0, Math.min(entries.length - 1, x));
    let offset = 0, target = 0, manual = false, manualTs = 0, raf = 0, prev = -1;
    function render() {
      const cur = Math.round(offset);
      if (cur !== djCur) { djCur = cur; djShow(cur); }   // обновить оверлей BPM/Key при смене главы
      els.forEach((e) => {
        const al = ANCHOR + (e.i - offset) * PITCH;
        const vis = al >= 3 && al <= L - 3;
        e.c.style.display = e.nm.style.display = e.tm.style.display = vis ? '' : 'none';
        if (!vis) return;
        const p = full.getPointAtLength(al), p2 = full.getPointAtLength(Math.min(al + 1, L));
        const ang = Math.atan2(p2.y - p.y, p2.x - p.x) * 180 / Math.PI;
        const isCur = e.i === cur, past = e.i < offset;
        e.nm.textContent = isCur ? e.label : trim(e.label);   // активная — целиком, остальные триммим
        e.c.setAttribute('cx', p.x); e.c.setAttribute('cy', p.y);
        if (isCur) { e.c.setAttribute('r', '0'); }
        else {
          e.c.setAttribute('r', '2.8');
          e.c.setAttribute('fill', past ? '#fff' : 'none'); e.c.setAttribute('fill-opacity', past ? '.5' : '1');
          e.c.setAttribute('stroke', '#fff'); e.c.setAttribute('stroke-opacity', past ? '0' : '.4');
        }
        const dy = e.above ? -13 : 20, ty = e.above ? -25 : 32;
        e.nm.setAttribute('x', p.x); e.nm.setAttribute('y', p.y + dy);
        e.tm.setAttribute('x', p.x); e.tm.setAttribute('y', p.y + ty);
        e.nm.setAttribute('transform', `rotate(${ang} ${p.x} ${p.y + dy})`);
        e.tm.setAttribute('transform', `rotate(${ang} ${p.x} ${p.y + ty})`);
        e.nm.setAttribute('fill', isCur ? '#fff' : (past ? '#777' : '#9a9a9a'));
        e.tm.setAttribute('fill', isCur ? '#cfcfcf' : (past ? '#555' : '#666'));
        e.nm.setAttribute('font-size', isCur ? '12' : '10');
      });
    }

    const v = videoEl();
    // Непрерывная петля: offset плавно догоняет цель (воспроизведение или ручной скролл).
    function frame() {
      if (manual && Date.now() - manualTs > 4000) manual = false;     // авто-возврат к плееру
      if (!manual && v) target = clampN(timeIndex(v.currentTime));
      const d = target - offset;
      offset += Math.abs(d) < 0.004 ? d : d * 0.2;                    // линейная интерполяция
      if (Math.abs(offset - prev) > 0.0004) { render(); prev = offset; } // не дёргаем DOM впустую
      raf = requestAnimationFrame(frame);
    }

    // Колесо — листать вдоль дуги (плавно, через цель).
    panel.addEventListener('wheel', (ev) => {
      manual = true; manualTs = Date.now();
      target = clampN(target + (ev.deltaY + ev.deltaX) * 0.004); ev.preventDefault();
    }, { passive: false });
    // Перетаскивание — 1:1.
    let drag = false, lx = 0;
    panel.addEventListener('pointerdown', (e) => { drag = true; lx = e.clientX; manual = true; manualTs = Date.now(); });
    const onMove = (e) => {
      if (!drag) return;
      const w = panel.clientWidth || 1000;
      target = offset = clampN(target - (e.clientX - lx) * (1000 / w) / PITCH);
      lx = e.clientX; manualTs = Date.now();
    };
    const onUp = () => { drag = false; };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);

    offset = target = v ? clampN(timeIndex(v.currentTime)) : 0;
    render(); prev = offset;
    raf = requestAnimationFrame(frame);
    panel._cleanup = () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }

  /* ============================================================
     DJ-анализ глав: BPM + тональность (Camelot) каждой главы.
     Тапаем <video> (createMediaElementSource отдаёт живой PCM, проверено
     в Arc), копим ~15с в чистой зоне главы, ресемплим в 44100 и шлём в
     Worker с essentia.js. Результат — в storage.local (ре-вотч мгновенный)
     и рядом с таймкодом. Звук не глушим: source → destination напрямую.
     ============================================================ */

  // Camelot по нотации essentia (мажор=…B, минор=…A; бемоли → диезы).
  const FLAT2SHARP = { Db: 'C#', Eb: 'D#', Gb: 'F#', Ab: 'G#', Bb: 'A#' };
  const CAMELOT_MAJ = { C: '8B', 'C#': '3B', D: '10B', 'D#': '5B', E: '12B', F: '7B', 'F#': '2B', G: '9B', 'G#': '4B', A: '11B', 'A#': '6B', B: '1B' };
  const CAMELOT_MIN = { C: '5A', 'C#': '12A', D: '7A', 'D#': '2A', E: '9A', F: '4A', 'F#': '11A', G: '6A', 'G#': '1A', A: '8A', 'A#': '3A', B: '10A' };
  function camelot(key, scale) {
    const k = FLAT2SHARP[key] || key;
    return (scale === 'minor' ? CAMELOT_MIN : CAMELOT_MAJ)[k] || '?';
  }
  // Гармоничность перехода относительно предыдущей главы (по Camelot).
  function camelotParts(cam) { const m = /^(\d{1,2})([AB])$/.exec(cam || ''); return m ? { n: +m[1], l: m[2] } : null; }
  function harmonicMove(prevCam, curCam) {
    const a = camelotParts(prevCam), b = camelotParts(curCam);
    if (!a || !b) return null;                                  // неизвестно
    if (a.n === b.n && a.l === b.l) return 'smooth';            // та же тональность
    const dn = Math.min((a.n - b.n + 12) % 12, (b.n - a.n + 12) % 12);
    if (a.l === b.l && dn === 1) return 'smooth';               // ±1 по той же букве
    if (a.n === b.n && a.l !== b.l) return 'smooth';            // относительный мажор/минор
    return 'jump';                                              // скачок/смена энергии
  }
  // HTML диджейской строки главы i: BPM в цвете темы + Camelot-токен, окрашенный по переходу.
  function djHtml(i) {
    const info = djData[i]; if (!info) return '';
    const bpm = Math.round(info.bpm);
    if (!info.cam || info.cam === '?') return String(bpm);
    const move = djData[i - 1] ? harmonicMove(djData[i - 1].cam, info.cam) : null;
    const cls = move === 'smooth' ? ' ytf-dj-smooth' : move === 'jump' ? ' ytf-dj-jump' : '';
    return `${bpm} · <span class="ytf-dj-cam${cls}">${info.cam}</span>`;
  }

  // Кэш результатов по видео: { idx: {bpm,key,scale,cam} }.
  function djCacheGet(vid) {
    return new Promise((res) => {
      try { chrome.storage.local.get(DJ_CACHE + vid, (r) => res((r && r[DJ_CACHE + vid]) || {})); }
      catch (_) { res({}); }
    });
  }
  function djCacheSet(vid, data) { try { chrome.storage.local.set({ [DJ_CACHE + vid]: data }); } catch (_) {} }

  // essentia крутим в offscreen-документе (extension-origin, свой CSP с wasm-unsafe-eval).
  // Worker из контент-скрипта нельзя: YouTube CSP режет blob-воркер, а chrome-extension://
  // воркер cross-origin. PCM шлём в offscreen через background; transfer по runtime недоступен,
  // поэтому Float32Array → base64 (раз в главу — терпимо).
  function f32ToB64(f32) {
    const u8 = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
    let s = ''; const CH = 0x8000;
    for (let i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
    return btoa(s);
  }
  function djAnalyzeBuf(pcm) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage({ type: 'djAnalyze', pcm: f32ToB64(pcm) }, (r) => {
          if (chrome.runtime.lastError) { reject(new Error(chrome.runtime.lastError.message)); return; }
          if (!r || r.error) { reject(new Error((r && r.error) || 'no-response')); return; }
          resolve(r);
        });
      } catch (e) { reject(e); }
    });
  }

  // Тап аудио (один раз; YouTube переиспользует <video> между SPA-навигациями).
  let actx = null, srcNode = null, spNode = null;
  let capturing = false, capChunks = [], capLen = 0, capTarget = 0, capDone = null;
  function onAudio(e) {
    e.outputBuffer.getChannelData(0).fill(0);          // тап-ветка молчит (звук идёт напрямую)
    if (!capturing) return;
    const inp = e.inputBuffer.getChannelData(0);
    capChunks.push(new Float32Array(inp)); capLen += inp.length;
    if (capLen >= capTarget) { capturing = false; const cb = capDone; capDone = null; cb && cb(); }
  }
  function ensureTap() {
    const v = videoEl();
    if (!v) throw new Error('нет video');
    if (!actx) {
      actx = new (window.AudioContext || window.webkitAudioContext)();
      const resume = () => { if (actx) actx.resume(); };           // на случай suspended без активации
      window.addEventListener('pointerdown', resume, { once: true, capture: true });
      window.addEventListener('keydown', resume, { once: true, capture: true });
    }
    if (actx.state === 'suspended') actx.resume();
    if (!srcNode) {
      srcNode = actx.createMediaElementSource(v);
      spNode = actx.createScriptProcessor(4096, 1, 1);
      spNode.onaudioprocess = onAudio;
      srcNode.connect(actx.destination);               // ← звук как был
      srcNode.connect(spNode);                          // ← тап
      spNode.connect(actx.destination);                 // SP обязан дотянуться до destination, чтобы тикать
    }
  }
  function captureLive(seconds) {
    return new Promise((resolve) => {
      capChunks = []; capLen = 0; capTarget = Math.floor(seconds * actx.sampleRate); capturing = true;
      capDone = () => {
        const b = new Float32Array(capLen);
        let o = 0; for (const c of capChunks) { b.set(c, o); o += c.length; }
        capChunks = []; resolve(b);
      };
    });
  }
  async function resampleMono(buf, srcSr, dstSr) {
    if (srcSr === dstSr) return new Float32Array(buf);
    const len = Math.ceil(buf.length * dstSr / srcSr);
    const off = new OfflineAudioContext(1, len, dstSr);
    const ab = off.createBuffer(1, buf.length, srcSr); ab.copyToChannel(buf, 0);
    const src = off.createBufferSource(); src.buffer = ab; src.connect(off.destination); src.start();
    return new Float32Array((await off.startRendering()).getChannelData(0));   // копия → можно transfer'ить
  }
  function rmsOf(buf) {
    let s = 0, n = 0; for (let i = 0; i < buf.length; i += 17) { s += buf[i] * buf[i]; n++; }
    return Math.sqrt(s / (n || 1));
  }
  function chapterAt(entries, t) {
    let idx = -1; for (let i = 0; i < entries.length; i++) { if (t >= entries[i].sec) idx = i; else break; }
    return idx;
  }

  // Захват + анализ текущей главы. Если ушли с главы/видео за время капчи — выбрасываем.
  async function djAnalyze(vid, entries, idx, panel) {
    if (djBusy || djUnavailable) return;
    djBusy = true;
    try {
      ensureTap();
      const raw = await captureLive(DJ_CAPTURE);
      const v = videoEl();
      if (currentVideoId() !== vid || !v || chapterAt(entries, v.currentTime) !== idx) return;
      if (rmsOf(raw) < 1e-4) return;                   // тишина — пауза/таб неактивен, повторим позже
      const pcm = await resampleMono(raw, actx.sampleRate, DJ_SR);
      const r = await djAnalyzeBuf(pcm);
      const info = { bpm: r.rhythmBpm, key: r.key, scale: r.scale, cam: camelot(r.key, r.scale) };
      djData[idx] = info;
      const data = await djCacheGet(vid); data[idx] = info; djCacheSet(vid, data);
      if (panel.isConnected && panel._djUpdate) panel._djUpdate(idx, info);
      console.log('%c[YTF-DJ]%c гл.' + (idx + 1) + ' «' + entries[idx].label + '» → BPM ' + r.rhythmBpm +
        ' (percival ' + r.percivalBpm + ', conf ' + r.rhythmConf + ') · ' + r.key + ' ' + r.scale + ' ' + info.cam,
        'color:#19ff6a;font-weight:700', 'color:inherit');
    } catch (e) {
      djUnavailable = true;   // не молотим на каждом timeupdate; перезагрузка снимет
      console.warn('[YTF-DJ] анализ отключён:', e && e.message || e);
    } finally { djBusy = false; }
  }

  // Навешиваем анализ на воспроизведение: ждём чистую зону главы, считаем недостающее.
  function djSetup(entries, vid, panel) {
    if (!djEnabled || !panel || !entries.length) return;
    djData = {};
    djCacheGet(vid).then((d) => {
      djData = d || {};
      if (panel.isConnected && panel._djUpdate) for (const k in djData) panel._djUpdate(+k, djData[k]);
    });
    const v = videoEl();
    if (!v) return;
    const onT = () => {
      if (djBusy) return;
      const t = v.currentTime, i = chapterAt(entries, t);
      if (i < 0 || djData[i]) return;
      const sec = entries[i].sec;
      const next = i + 1 < entries.length ? entries[i + 1].sec : (v.duration || sec + 1e9);
      if (next - sec < DJ_LEAD + DJ_CAPTURE + DJ_TAIL) return;   // глава коротка для окна
      // Окно прижато к началу главы (ml-4): запуск через DJ_LEAD от старта — быстрый ридаут,
      // mix-in уже позади. До конца главы ещё влезает хвост (на случай захода в середину после seek).
      const winStart = sec + DJ_LEAD;
      if (t >= winStart && t + DJ_CAPTURE <= next - DJ_TAIL) djAnalyze(vid, entries, i, panel);
    };
    v.addEventListener('timeupdate', onT);
    panel._djCleanup = () => v.removeEventListener('timeupdate', onT);
  }

  /* ---------- Оркестрация -------------------------------------- */
  function currentVideoId() {
    const m = location.search.match(/[?&]v=([\w-]{11})/);
    return m ? m[1] : null;
  }

  // Возвращает 'done' — отработали по этому видео; 'retry' — страница ещё догружается.
  async function run() {
    if (ON_MUSIC || !enabled) { removePanel(); return 'done'; }
    if (!location.pathname.startsWith('/watch')) { removePanel(); lastVid = null; return 'done'; }
    const vid = currentVideoId();
    if (!vid) return 'retry';
    if (vid === lastVid) return 'done';   // уже обработано (или скан в процессе)
    if (!panelHost()) return 'retry';     // контейнер под плеером ещё не готов

    const my = ++runToken;

    // Тянем /watch?v=… — оттуда и полное описание, и токен комментов.
    const info = await fetchWatchData(vid);
    if (my !== runToken) return 'done';   // ушли на другое видео — устаревший проход
    if (!info) return 'retry';            // сеть подвисла — повторим
    lastVid = vid;                        // коммит после успешной загрузки
    removePanel();

    // 1) Описание (полный shortDescription, не обрезанный DOM).
    if (info.description) {
      const fromDesc = parseSetlist(info.description);
      if (fromDesc.length >= MIN_DESC) { renderPanel(fromDesc, vid); return 'done'; }
    }

    // 2) Комментарии — innertube постранично.
    if (!info.token) return 'done';
    const found = await scanComments(info);
    if (my !== runToken) return 'done';
    if (found.length >= MIN_COMMENT) renderPanel(found, vid);
    return 'done';
  }

  // Сразу после SPA-навигации описание/ytInitialData ещё не готовы — ретраим, пока не готово.
  let retries = 0, timer = null;
  function schedule() {
    if (!enabled) return;
    clearTimeout(timer);
    retries = 0;
    tick();
  }
  function tick() {
    if (!enabled || !location.pathname.startsWith('/watch')) { removePanel(); return; }
    run().then((status) => {
      if (status === 'retry' && retries < 8) { retries++; timer = setTimeout(tick, 700); }
    });
  }

  document.addEventListener('yt-navigate-finish', schedule);
  window.addEventListener('load', schedule);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) schedule(); });
})();
