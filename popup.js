'use strict';

const TOGGLES = [
  { key: 'sidebar',       title: 'Похожие видео сбоку',      desc: 'Колонка справа от плеера (похожие + автоплей)' },
  { key: 'comments',      title: 'Комментарии',              desc: 'Раздел комментариев под видео' },
  { key: 'shorts',        title: 'Shorts',                   desc: 'Полки и ссылки на Shorts везде' },
  { key: 'endCards',      title: 'Подсказки в конце',        desc: 'Плитки видео поверх финала ролика' },
  { key: 'infoCards',     title: 'Карточки-подсказки',       desc: 'Всплывающие «i» в углу плеера' },
  { key: 'hoverPreview',  title: 'Автопревью при наведении', desc: 'Видео не проигрывается под курсором' },
  { key: 'notifications', title: 'Счётчик уведомлений',      desc: 'Красный бейдж на колокольчике' },
  { key: 'liveChat',      title: 'Чат трансляций',           desc: 'Боковой чат на стримах' },
  { key: 'merch',         title: 'Товары под видео',         desc: 'Полки мерча и билетов' },
  { key: 'autoplayOff',   title: 'Выключить автоплей',       desc: 'Не запускать следующее видео автоматически' },
  { key: 'oled',          title: '⬛ Чёрный фон (OLED)',      desc: 'Чистый чёрный вместо тёмно-серого (нужна тёмная тема YouTube)' },
  { key: 'setlist',       title: '🎬 Главы и таймкоды',       desc: 'Таймкоды из описания/комментов → оглавление под плеером (концерты, туториалы, подкасты)' },
  { key: 'dj',            title: '🎚 BPM / тональность глав', desc: 'BPM и тональность (Camelot) каждого трека сета — локально по звуку, рядом с таймкодом' },
  { key: 'debug',         title: '🔍 Показывать вердикты',   desc: 'Не прячет видео, а помечает решения ИИ и считает статистику — для отладки' },
];

const DEFAULTS = {
  feedMode: 'ai',
  allowList: '',
  blockList: '',
  sidebar: true, comments: true, shorts: true, endCards: true, infoCards: true,
  hoverPreview: true, notifications: true, liveChat: true, merch: true, autoplayOff: true,
  oled: true,
  setlist: true,
  setlistTheme: 'telemetry',
  dj: true,
  debug: false,
};

const $ = (s) => document.querySelector(s);
const segButtons = [...document.querySelectorAll('#feedMode button')];
const themeButtons = [...document.querySelectorAll('#setlistTheme button')];
const aiBox = $('#ai');
const listsBox = $('#lists');
const allowEl = $('#allowList');
const blockEl = $('#blockList');
const togglesEl = $('#toggles');
const statusEl = $('#aiStatus');
const statusText = statusEl.querySelector('.ai-status-text');

let currentMode = 'ai';
let pollTimer = null;

function reflectMode(mode) {
  currentMode = mode;
  segButtons.forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  aiBox.classList.toggle('hidden', mode !== 'ai');
  listsBox.classList.toggle('hidden', mode !== 'ai' && mode !== 'curated');
  if (mode === 'ai') startPolling();
  else stopPolling();
}

/* ---------- статус локальной модели -------------------------- */
const STATUS_TEXT = {
  available: 'Модель готова — работает локально',
  downloading: 'Скачивается…',
  downloadable: 'Готова к загрузке — нажми кнопку ниже',
  unavailable: 'Нужен WebGPU — модель не запустилась (см. README)',
  unknown: 'Проверяю модель…',
};

function setStatus(state, progress) {
  const s = state || 'unknown';
  statusEl.classList.remove('is-available', 'is-downloading', 'is-downloadable', 'is-unavailable');
  if (s === 'available') statusEl.classList.add('is-available');
  else if (s === 'downloading') statusEl.classList.add('is-downloading');
  else if (s === 'downloadable') statusEl.classList.add('is-downloadable');
  else if (s === 'unavailable') statusEl.classList.add('is-unavailable');
  let text = STATUS_TEXT[s] || STATUS_TEXT.unknown;
  if (s === 'downloading' && progress) text = `Скачивается… ${progress}%`;
  statusText.textContent = text;
}

function refreshStatus() {
  try {
    chrome.runtime.sendMessage({ type: 'aiStatus' }, (r) => {
      if (chrome.runtime.lastError || !r) { setStatus('unavailable'); return; }
      setStatus(r.state, r.progress);
    });
  } catch (_) { setStatus('unavailable'); }
}

function startPolling() {
  refreshStatus();
  if (pollTimer) return;
  pollTimer = setInterval(refreshStatus, 2000);
}
function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}

$('#aiSetup').addEventListener('click', () => {
  setStatus('downloading');
  try {
    chrome.runtime.sendMessage({ type: 'warmup' }, (r) => {
      if (chrome.runtime.lastError || !r) { setStatus('unavailable'); return; }
      setStatus(r.state, r.progress);
    });
  } catch (_) { setStatus('unavailable'); }
});

/* ---------- переключатели ------------------------------------ */
function renderToggles(s) {
  togglesEl.innerHTML = '';
  for (const item of TOGGLES) {
    const on = s[item.key] !== false;
    const li = document.createElement('li');
    const label = document.createElement('label');
    label.className = 'row';
    const text = document.createElement('span');
    text.className = 'text';
    const title = document.createElement('span'); title.className = 'title'; title.textContent = item.title;
    const desc = document.createElement('span'); desc.className = 'desc'; desc.textContent = item.desc;
    text.append(title, desc);
    const input = document.createElement('input');
    input.type = 'checkbox'; input.checked = on; input.dataset.key = item.key;
    const sw = document.createElement('span'); sw.className = 'switch';
    label.append(text, input, sw);
    li.append(label);
    togglesEl.append(li);
  }
}

function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

/* ---------- инициализация ------------------------------------ */
function reflectTheme(t) {
  const cur = t === 'hud' ? 'hud' : 'telemetry';
  themeButtons.forEach((b) => b.classList.toggle('active', b.dataset.theme === cur));
}

chrome.storage.sync.get(DEFAULTS, (s) => {
  allowEl.value = s.allowList || '';
  blockEl.value = s.blockList || '';
  renderToggles(s);
  reflectTheme(s.setlistTheme);
  reflectMode(s.feedMode || 'ai');
});

themeButtons.forEach((b) => b.addEventListener('click', () => {
  reflectTheme(b.dataset.theme);
  chrome.storage.sync.set({ setlistTheme: b.dataset.theme });
}));

segButtons.forEach((b) => b.addEventListener('click', () => {
  reflectMode(b.dataset.mode);
  chrome.storage.sync.set({ feedMode: b.dataset.mode });
}));

allowEl.addEventListener('input', debounce(() => chrome.storage.sync.set({ allowList: allowEl.value }), 400));
blockEl.addEventListener('input', debounce(() => chrome.storage.sync.set({ blockList: blockEl.value }), 400));

togglesEl.addEventListener('change', (e) => {
  const cb = e.target.closest('input[type="checkbox"]');
  if (!cb) return;
  chrome.storage.sync.set({ [cb.dataset.key]: cb.checked });
});

$('#reset').addEventListener('click', () => {
  chrome.storage.sync.set(DEFAULTS, () => {
    allowEl.value = '';
    blockEl.value = '';
    renderToggles(DEFAULTS);
    reflectTheme(DEFAULTS.setlistTheme);
    reflectMode(DEFAULTS.feedMode);
  });
});
