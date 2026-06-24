'use strict';

/* ============================================================
   YouTube Focus — service worker (роутер).
   В SW нет WebGPU, поэтому LLM крутится в offscreen-документе.
   Здесь — создание offscreen, маршрутизация classify/warmup/status
   между content.js / popup и offscreen, кэш статуса модели.
   ============================================================ */

let llmStatus = { state: 'idle', progress: 0, text: '' };

async function ensureOffscreen() {
  // Уже есть?
  try {
    if (chrome.offscreen.hasDocument) {
      const has = await chrome.offscreen.hasDocument();
      if (has) return;
    }
  } catch (_) {}
  try {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['WORKERS'],
      justification: 'Локальная ИИ-модель (WebGPU) для оценки видео в ленте YouTube.',
    });
  } catch (e) {
    const s = String(e || '');
    // гонка: документ уже создаётся/создан — это нормально
    if (!/single offscreen|already/i.test(s)) throw e;
  }
}

function mapState(s) {
  return ({
    ready: 'available',
    downloading: 'downloading',
    error: 'unavailable',
    idle: 'downloadable',
  })[s] || 'downloadable';
}

async function callOffscreen(message) {
  await ensureOffscreen();
  return chrome.runtime.sendMessage({ target: 'offscreen', ...message });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;
  if (msg.target === 'offscreen') return false; // адресовано offscreen — не наше

  // offscreen шлёт нам прогресс/состояние модели
  if (msg.type === 'llm-status') {
    if (msg.status) llmStatus = msg.status;
    return false;
  }

  // content.js просит классификацию
  if (msg.type === 'classify') {
    callOffscreen({ type: 'classify', items: msg.items })
      .then((r) => sendResponse(r || { error: 'no-response' }))
      .catch((e) => sendResponse({ error: String((e && e.message) || e) }));
    return true;
  }

  // setlist.js просит BPM/Key главы (essentia в offscreen)
  if (msg.type === 'djAnalyze') {
    callOffscreen({ type: 'djAnalyze', pcm: msg.pcm })
      .then((r) => sendResponse(r || { error: 'no-response' }))
      .catch((e) => sendResponse({ error: String((e && e.message) || e) }));
    return true;
  }

  // 👍/👎 и сброс вкуса
  if (msg.type === 'feedback' || msg.type === 'resetTaste') {
    callOffscreen({ type: msg.type, id: msg.id, thumb: msg.thumb, vote: msg.vote })
      .then((r) => sendResponse(r || { ok: false }))
      .catch((e) => sendResponse({ error: String((e && e.message) || e) }));
    return true;
  }

  // popup спрашивает статус модели
  if (msg.type === 'aiStatus') {
    sendResponse({ state: mapState(llmStatus.state), progress: llmStatus.progress });
    return false;
  }

  // popup нажал «скачать/включить»
  if (msg.type === 'warmup') {
    callOffscreen({ type: 'warmup' })
      .then((r) => {
        if (r && r.status) llmStatus = r.status;
        sendResponse({ state: mapState(llmStatus.state), progress: llmStatus.progress });
      })
      .catch((e) => sendResponse({ state: 'unavailable', error: String((e && e.message) || e) }));
    return true;
  }

  return false;
});
