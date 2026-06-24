'use strict';

/* ============================================================
   YouTube Focus — content script.

   Слои:
   1. «Намерение» — булевы опции → классы на <html>, скрытие в CSS.
      Поиск/подписки/каналы/плейлисты/музыку не трогаем.
   2. Главная страница — четыре режима:
        hide     — скрыть ленту целиком
        ai       — локальный CLIP (WebGPU) судит по обложке: кликбейт +
                   обучение на 👍/👎; вердикты приходят в фоне
        curated  — оставить видео по белому списку (каналы/слова)
        show     — обычная лента
   Белый/чёрный списки работают как жёсткие переопределения и как
   откат, если ИИ недоступен.
   ============================================================ */

const ON_MUSIC = location.hostname === 'music.youtube.com';
const HOME = 'ytd-browse[page-subtype="home"]';
const HOME_ITEMS = `${HOME} ytd-rich-item-renderer`;

const FEATURES = {
  sidebar:       'ytf-hide-sidebar',
  comments:      'ytf-hide-comments',
  shorts:        'ytf-hide-shorts',
  endCards:      'ytf-hide-endcards',
  infoCards:     'ytf-hide-infocards',
  hoverPreview:  'ytf-hide-hoverpreview',
  notifications: 'ytf-hide-notifications',
  liveChat:      'ytf-hide-livechat',
  merch:         'ytf-hide-merch',
  oled:          'ytf-oled',   // чистый чёрный фон поверх тёмной темы
};

// Режим «ИИ»: фильтр чисто визуальный — CLIP по обложкам (кликбейт) +
// обучение на 👍/👎. Текстового описания интересов больше нет: пиксели не
// читают рубрику. Точечные правила — через «Всегда оставлять / прятать».
const DEFAULTS = {
  feedMode: 'ai',        // 'hide' | 'ai' | 'curated' | 'show'
  allowList: '',         // всегда оставлять (каналы/слова)
  blockList: '',         // всегда прятать (стоп-слова)
  sidebar: true,
  comments: true,
  shorts: true,
  endCards: true,
  infoCards: true,
  hoverPreview: true,
  notifications: true,
  liveChat: true,
  merch: true,
  autoplayOff: true,
  oled: true,
  debug: false,
};

const state = { feedMode: 'ai', allow: [], block: [], debug: false };
let aiBusy = false;
let aiUnavailable = false;
let scheduled = false; // объявлено тут, чтобы applySettings(DEFAULTS) при старте не упал в TDZ

function parseList(str) {
  return (str || '').split(/[\n,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
}

function applySettings(s) {
  const root = document.documentElement;
  for (const key in FEATURES) root.classList.toggle(FEATURES[key], s[key] !== false);

  const prevMode = state.feedMode;

  state.feedMode = s.feedMode || 'ai';
  state.allow = parseList(s.allowList);
  state.block = parseList(s.blockList);
  state.debug = !!s.debug;

  const filtering = state.feedMode === 'ai' || state.feedMode === 'curated';
  root.classList.toggle('ytf-feed-hide', state.feedMode === 'hide');
  root.classList.toggle('ytf-feed-filter', filtering);
  root.classList.toggle('ytf-ai-active', state.feedMode === 'ai');
  root.classList.toggle('ytf-autoplay-off', s.autoplayOff !== false);
  root.classList.toggle('ytf-debug', state.debug);
  refreshDebug();

  if (state.feedMode !== prevMode) {
    aiUnavailable = false;
    resetFeedMarkers();
  }

  if (filtering) scheduleFilter();
  else { resetFeedMarkers(); }
}

// 1. Дефолты сразу — чтобы не мигало. 2. Реальные настройки. 3. Изменения.
applySettings(DEFAULTS);
chrome.storage.sync.get(DEFAULTS, applySettings);
chrome.storage.onChanged.addListener((c, area) => {
  if (area === 'sync') chrome.storage.sync.get(DEFAULTS, applySettings);
});

/* ---------- Извлечение данных видео из DOM ------------------- */
function getTitle(item) {
  const el = item.querySelector(
    '#video-title, a#video-title-link, yt-formatted-string#video-title, h3 a.yt-lockup-metadata-view-model__title, .yt-lockup-metadata-view-model__title, h3 a'
  );
  let t = el ? (el.getAttribute('title') || el.textContent || '') : '';
  if (!t.trim()) {
    const a = item.querySelector('a[href*="/watch"][aria-label], a[href*="/watch"][title]');
    if (a) t = a.getAttribute('aria-label') || a.getAttribute('title') || '';
  }
  return t.trim();
}
function getChannel(item) {
  const c = item.querySelector(
    'ytd-channel-name a, ytd-channel-name #text, #channel-name a, #text.ytd-channel-name, .yt-content-metadata-view-model__metadata-text'
  );
  return c ? (c.textContent || '').trim() : '';
}
function itemText(item) {
  return (getChannel(item) + ' ' + getTitle(item)).toLowerCase();
}

function itemId(item) {
  const a = item.querySelector('a#video-title-link, a#video-title, a#thumbnail');
  const href = (a && a.getAttribute('href')) || '';
  const m = href.match(/[?&]v=([\w-]{6,})/);
  return m ? m[1] : (getTitle(item) || href);
}

/* ---------- Обложка и музыкальный гейт ----------------------- */
function videoIdOf(item) {
  // Сканируем все ссылки плитки — устойчиво к смене вёрстки (lockup view-model и пр.).
  for (const a of item.querySelectorAll('a[href]')) {
    const m = (a.getAttribute('href') || '').match(/(?:[?&]v=|\/shorts\/|\/embed\/)([\w-]{11})/);
    if (m) return m[1];
  }
  return null;
}
function thumbOf(item) {
  const vid = videoIdOf(item);
  if (vid) return `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`;
  const img = item.querySelector('img[src*="i.ytimg.com/vi/"]'); // запасной путь
  return (img && img.getAttribute('src')) || '';
}
// Музыка почти всегда = легит-«горячее»; YouTube её и так помечает. Оставляем мимо CLIP.
const MUSIC_RE = /\(official\s*(music\s*)?(video|audio)\)|\[official\s*(music\s*)?(video|audio)\]|official\s*music\s*video|\blyrics?\b|\bvevo\b|\bfeat\.|\bft\./i;
function isMusicItem(title, channel) {
  return MUSIC_RE.test(title || '') || /(VEVO|- Topic)$/i.test((channel || '').trim());
}

function gridContents() {
  return document.querySelector(`${HOME} ytd-rich-grid-renderer #contents`);
}
function ensureHint(text) {
  let hint = document.getElementById('ytf-empty-hint');
  if (!text) { if (hint) hint.remove(); return; }
  const grid = gridContents();
  if (!grid) return;
  if (!hint) { hint = document.createElement('div'); hint.id = 'ytf-empty-hint'; grid.prepend(hint); }
  hint.textContent = text;
}

function resetFeedMarkers() {
  document.querySelectorAll(HOME_ITEMS).forEach((i) => {
    delete i.dataset.ytfAi;
    if (i.style.display === 'none') i.style.display = '';
  });
  ensureHint(null);
}

/* ---------- Диспетчер фильтра -------------------------------- */
function homeActive() {
  return !ON_MUSIC && location.pathname === '/' && !document.hidden &&
    (state.feedMode === 'ai' || state.feedMode === 'curated');
}

function scheduleFilter() {
  if (!homeActive()) return;
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    if (state.feedMode === 'ai') filterFeedAI();
    else filterFeedList();
  });
}

/* ---------- Режим «Список» (белый список) -------------------- */
function filterFeedList() {
  if (!homeActive()) return;
  const items = document.querySelectorAll(HOME_ITEMS);
  if (!items.length) return;

  if (state.allow.length === 0) {
    items.forEach((i) => { i.style.display = 'none'; });
    ensureHint('YouTube Focus · режим «Список»: добавь каналы или слова в «Всегда оставлять» (иконка расширения) — и подходящие видео появятся здесь.');
    return;
  }
  let kept = 0;
  items.forEach((item) => {
    const text = itemText(item);
    const keep = state.allow.some((w) => text.includes(w)) && !state.block.some((w) => text.includes(w));
    item.style.display = keep ? '' : 'none';
    if (keep) kept++;
  });
  ensureHint(kept === 0 ? 'YouTube Focus · совпадений с белым списком пока нет. Листай вниз или добавь ещё каналы/слова.' : null);
}

/* ---------- Режим «ИИ» (локальный CLIP по обложкам) --------- */
// Скрытие помеченных видео делает CSS (.ytf-ai-active … [data-ytf-ai="hide"]).
// JS проставляет data-ytf-ai по вердикту модели/списков.
function mark(item, keep, reason, score) {
  const prev = item.dataset.ytfAi;
  item.dataset.ytfAi = keep ? 'keep' : 'hide';
  if (reason) item.dataset.ytfReason = reason;
  if (score != null) item.dataset.ytfScore = String(Math.round(score * 100));
  if (!prev || prev === 'pending') bumpStats(keep, reason); // считаем решение один раз
  if (state.debug) renderBadge(item);
}

/* ---------- Отладка: видимые вердикты + статистика ----------- */
const stats = { hidden: 0, kept: 0, by: {} };
function bumpStats(keep, reason) {
  if (keep) stats.kept++; else stats.hidden++;
  const k = (keep ? '✅' : '🚮') + (reason || '?');
  stats.by[k] = (stats.by[k] || 0) + 1;
  if (state.debug) renderStatsBox();
}
function renderBadge(item) {
  const hide = item.dataset.ytfAi === 'hide';
  const reason = item.dataset.ytfReason || (hide ? 'hide' : 'keep');
  const score = item.dataset.ytfScore;
  let b = item.querySelector(':scope > .ytf-badge');
  if (!b) { b = document.createElement('span'); b.className = 'ytf-badge'; item.appendChild(b); }
  b.dataset.k = hide ? 'hide' : 'keep';
  b.textContent = (hide ? '🚮 ' : '✅ ') + reason + (score ? ' ' + score : '');
}
const tasteCounts = { liked: 0, disliked: 0 };
function renderStatsBox() {
  let box = document.getElementById('ytf-stats');
  if (!box) {
    box = document.createElement('div'); box.id = 'ytf-stats';
    const txt = document.createElement('span'); txt.className = 'ytf-stats-txt';
    const reset = document.createElement('button'); reset.className = 'ytf-reset'; reset.textContent = 'сброс вкуса';
    reset.addEventListener('click', resetTaste);
    box.append(txt, reset);
    document.body.appendChild(box);
  }
  const parts = Object.entries(stats.by).sort().map(([k, v]) => `${k} ${v}`).join('  ');
  box.querySelector('.ytf-stats-txt').textContent =
    `YTF · скрыто ${stats.hidden} · оставлено ${stats.kept}\nвкус: 👍${tasteCounts.liked} 👎${tasteCounts.disliked}   ${parts}\n`;
}
function refreshDebug() {
  if (state.debug) {
    document.querySelectorAll(`${HOME_ITEMS}[data-ytf-ai]`).forEach(renderBadge);
    renderStatsBox();
  } else {
    document.querySelectorAll('.ytf-badge').forEach((b) => b.remove());
    const box = document.getElementById('ytf-stats'); if (box) box.remove();
  }
}

/* ---------- 👍/👎: обучение вкусу ---------------------------- */
function ensureVoteButtons(item) {
  if (item.querySelector(':scope > .ytf-vote')) return;
  const wrap = document.createElement('div'); wrap.className = 'ytf-vote';
  const mk = (txt, title, vote) => {
    const b = document.createElement('button'); b.textContent = txt; b.title = title;
    b.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); sendFeedback(item, vote); });
    return b;
  };
  wrap.append(mk('👍', 'Больше такого', 'up'), mk('👎', 'Меньше такого — скрыть похожее', 'down'));
  item.appendChild(wrap);
}
function sendFeedback(item, vote) {
  const id = itemId(item), thumb = thumbOf(item);
  chrome.runtime.sendMessage({ type: 'feedback', id, thumb, vote }, (r) => {
    if (r && typeof r.disliked === 'number') { tasteCounts.liked = r.liked; tasteCounts.disliked = r.disliked; }
    resetFeedMarkers();          // вердикты протухли — переоценим с обновлённым вкусом
    scheduleFilter();
    if (state.debug) renderStatsBox();
  });
}
function resetTaste() {
  chrome.runtime.sendMessage({ type: 'resetTaste' }, () => {
    tasteCounts.liked = 0; tasteCounts.disliked = 0;
    resetFeedMarkers(); scheduleFilter();
    if (state.debug) renderStatsBox();
  });
}

// Откат, когда локальный ИИ недоступен (нет WebGPU или модель не загрузилась).
function fallbackNoAI() {
  // Снимаем CSS-скрытие, иначе вся лента останется невидимой.
  document.documentElement.classList.remove('ytf-ai-active');
  if (state.allow.length) { filterFeedList(); return; }
  resetFeedMarkers();
  ensureHint('YouTube Focus · не удалось запустить локальную модель (нужен WebGPU). Показана вся лента — попробуй «Скачать/включить ИИ» в настройках или режим «Список».');
}

function updateAiHint() {
  if (!homeActive() || state.feedMode !== 'ai') return;
  if (aiUnavailable) return; // подсказку ставит fallbackNoAI()
  // Лента видна сразу, слоп исчезает по мере ответов модели — баннер не нужен.
  ensureHint(null);
}

async function filterFeedAI() {
  if (!homeActive() || state.feedMode !== 'ai') return;

  // ИИ ранее не завёлся — откатываемся на белый список.
  if (aiUnavailable) { fallbackNoAI(); return; }

  if (aiBusy) return;

  document.querySelectorAll(HOME_ITEMS).forEach(ensureVoteButtons);

  const fresh = [];
  document.querySelectorAll(HOME_ITEMS).forEach((item) => {
    if (item.dataset.ytfAi) return;                 // уже обработан
    const title = getTitle(item);
    if (!title) return;                             // заголовок ещё не отрисовался — поймаем на следующем проходе
    const text = (getChannel(item) + ' ' + title).toLowerCase();
    if (state.block.length && state.block.some((w) => text.includes(w))) { mark(item, false, 'blocklist'); return; }
    if (state.allow.length && state.allow.some((w) => text.includes(w))) { mark(item, true, 'allow'); return; }
    if (isMusicItem(title, getChannel(item))) { mark(item, true, 'music'); return; } // музыка → оставляем (гейт)
    // Текстовая эвристика убрана: правило визуальное, а она мажет по легит-авторам
    // с резкими заголовками (ThePrimeagen и пр.). Решает обложка. Точечный текст — через «Всегда прятать».
    item.dataset.ytfAi = 'pending';                 // CSS прячет до вердикта по обложке
    fresh.push(item);
  });

  if (!fresh.length) { updateAiHint(); return; }

  aiBusy = true; updateAiHint();
  try {
    for (let i = 0; i < fresh.length; i += 8) {
      const chunk = fresh.slice(i, i + 8);
      const items = chunk.map((el) => ({ id: itemId(el), thumb: thumbOf(el) }));
      let resp;
      try { resp = await chrome.runtime.sendMessage({ type: 'classify', items }); }
      catch (e) { resp = { error: String(e) }; }

      if (!resp || resp.error) {
        chunk.forEach((el) => mark(el, true, 'failopen'));  // fail-open: показываем
        if (resp && resp.error) { aiUnavailable = true; break; }
        continue;
      }
      chunk.forEach((el) => { const v = resp.verdicts[itemId(el)]; mark(el, v ? v.keep : true, v ? v.reason : 'ok', v ? v.p : null); });
      updateAiHint();
    }
  } finally {
    aiBusy = false;
    if (aiUnavailable) fallbackNoAI();
    updateAiHint();
  }
}

/* ---------- Наблюдатель за подгрузкой ленты ------------------ */
function startObserver() {
  if (!document.body) { document.addEventListener('DOMContentLoaded', startObserver, { once: true }); return; }
  new MutationObserver(scheduleFilter).observe(document.body, { childList: true, subtree: true });
}
startObserver();

/* ---------- Выключение автоплея ------------------------------ */
function tryDisableAutoplay(attempts) {
  if (ON_MUSIC) return;
  if (!document.documentElement.classList.contains('ytf-autoplay-off')) return;
  if (!location.pathname.startsWith('/watch')) return;
  const toggle = document.querySelector('.ytp-autonav-toggle-button');
  if (toggle) {
    if (toggle.getAttribute('aria-checked') === 'true') toggle.click();
    return;
  }
  if (attempts > 0) setTimeout(() => tryDisableAutoplay(attempts - 1), 500);
}

document.addEventListener('yt-navigate-finish', () => { scheduleFilter(); tryDisableAutoplay(12); });
window.addEventListener('load', () => { scheduleFilter(); tryDisableAutoplay(12); });
// Вкладку снова открыли — догоняем то, что подгрузилось, пока фильтр спал.
document.addEventListener('visibilitychange', () => { if (!document.hidden) scheduleFilter(); });
