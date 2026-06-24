'use strict';

/* ============================================================
   YouTube Focus — offscreen: CLIP-фильтр обложек (WebGPU).
   • Универсальные якоря: кликбейт (zero-shot).
   • Личный вкус: 👍/👎 → профиль эмбеддингов в storage; прячем
     обложки, близкие по вектору к 👎 (reason 'taste'). Без списков.
   Библиотека и ORT-wasm самохостятся; веса CLIP тянутся с HF.
   ============================================================ */

import { pipeline, env, RawImage } from './lib/transformers.min.js';

env.backends.onnx.wasm.wasmPaths = chrome.runtime.getURL('lib/');
env.backends.onnx.wasm.numThreads = 1;
env.allowLocalModels = false;
env.allowRemoteModels = true;

const MODEL = 'Xenova/clip-vit-base-patch16';
const HIDE_THRESHOLD = 0.8;   // P(bait) для якоря кликбейта
const TASTE_THRESHOLD = 0.8;  // косинус-близость к 👎, выше которой прячем
const PROFILE_KEY = 'ytfTaste';
const MAX_PROFILE = 300;

const ANCHORS = [
  { name: 'clickbait', bad: true,  text: 'a clickbait video thumbnail with an exaggerated shocked or surprised face and red arrows or circles pointing at something' },
  { name: 'fitness',   bad: false, text: 'a fitness, workout, sports, dance or swimming video thumbnail' },
  { name: 'music',     bad: false, text: 'a music video, concert or live performance thumbnail' },
  { name: 'normal',    bad: false, text: 'a normal, ordinary, informative video thumbnail' },
];
const TEXTS = ANCHORS.map((a) => a.text);
const BY_TEXT = new Map(ANCHORS.map((a) => [a.text, a]));

let clf = null, embedder = null, loadingPromise = null;
let status = { state: 'idle', progress: 0, text: '' };
let profile = { liked: [], disliked: [] };
const cache = new Map(); // id -> { e, anchorHide, topName, pBad }

function pushStatus() { chrome.runtime.sendMessage({ type: 'llm-status', status }).catch(() => {}); }

// Профиль вкуса из storage (переживает перезагрузки).
// chrome.storage бывает недоступен в offscreen Arc — оборачиваем, чтобы
// отсутствие storage не роняло инициализацию модуля (иначе «иишка слетает»).
const store = (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) || null;
if (store) {
  try {
    store.get(PROFILE_KEY, (r) => {
      if (r && r[PROFILE_KEY] && Array.isArray(r[PROFILE_KEY].disliked)) profile = r[PROFILE_KEY];
    });
  } catch (_) {}
}
function saveProfile() { if (store) { try { store.set({ [PROFILE_KEY]: profile }); } catch (_) {} } }

function getEngines() {
  if (clf && embedder) return Promise.resolve();
  if (!loadingPromise) {
    status = { state: 'downloading', progress: 0, text: 'CLIP' }; pushStatus();
    loadingPromise = Promise.all([
      pipeline('zero-shot-image-classification', MODEL, {
        device: 'webgpu', dtype: 'fp32',
        progress_callback: (p) => { if (p.status === 'progress' && p.file) { status = { state: 'downloading', progress: Math.round(p.progress || 0), text: p.file }; pushStatus(); } },
      }),
      pipeline('image-feature-extraction', MODEL, { device: 'webgpu', dtype: 'fp32' }),
    ]).then(([c, e]) => {
      clf = c; embedder = e; status = { state: 'ready', progress: 100, text: '' }; pushStatus();
    }).catch((err) => {
      status = { state: 'error', progress: 0, text: String((err && err.message) || err) }; pushStatus();
      loadingPromise = null; throw err;
    });
  }
  return loadingPromise;
}

/* ---------- Векторная математика ----------------------------- */
function norm(v) { let s = 0; for (const x of v) s += x * x; s = Math.sqrt(s) || 1; const o = new Array(v.length); for (let i = 0; i < v.length; i++) o[i] = v[i] / s; return o; }
function dot(a, b) { let d = 0; for (let i = 0; i < a.length; i++) d += a[i] * b[i]; return d; }
function maxSim(e, list) { let m = -1; for (const v of list) { const s = dot(e, v); if (s > m) m = s; } return m; }

async function embedImage(img) {
  try { const out = await embedder(img); return norm(Array.from(out.data)); }
  catch (_) { return null; } // эмбеддинг недоступен → вкус выключается мягко, якоря работают
}

async function anchorVerdict(img) {
  let res;
  try { res = await clf(img, TEXTS); }
  catch (_) { return { anchorHide: false, topName: 'ok', pBad: 0 }; }
  let pBad = 0;
  for (const r of res) if (BY_TEXT.get(r.label).bad) pBad += r.score;
  const top = BY_TEXT.get(res[0].label);
  return { anchorHide: top.bad && pBad >= HIDE_THRESHOLD, topName: top.name, pBad };
}

// Вердикт из закэшированной записи + текущего профиля (дёшево, без переэмбеддинга).
function verdictFor(entry) {
  const dislikeSim = entry.e ? maxSim(entry.e, profile.disliked) : -1;
  const likeSim = entry.e ? maxSim(entry.e, profile.liked) : -1;
  const tasteHide = dislikeSim >= TASTE_THRESHOLD && dislikeSim > likeSim;
  const keep = !(entry.anchorHide || tasteHide);
  const reason = keep ? 'ok' : (entry.anchorHide ? entry.topName : 'taste');
  const p = entry.anchorHide ? entry.pBad : (tasteHide ? dislikeSim : entry.pBad);
  return { keep, reason, p: Math.round(p * 100) / 100 };
}

async function classifyItems(items) {
  await getEngines();
  const verdicts = {};
  for (const it of (items || []).slice(0, 40)) {
    if (!it.thumb) { verdicts[it.id] = { keep: true, reason: 'no-thumb', p: 0 }; continue; }
    let entry = cache.get(it.id);
    if (!entry) {
      let img;
      try { img = await RawImage.read(it.thumb); }
      catch (_) { verdicts[it.id] = { keep: true, reason: 'err', p: 0 }; continue; }
      const e = await embedImage(img);
      const a = await anchorVerdict(img);
      entry = { e, anchorHide: a.anchorHide, topName: a.topName, pBad: a.pBad };
      cache.set(it.id, entry);
    }
    verdicts[it.id] = verdictFor(entry);
  }
  if (cache.size > 3000) for (const k of [...cache.keys()].slice(0, 1000)) cache.delete(k);
  return verdicts;
}

async function addFeedback(id, thumb, vote) {
  await getEngines();
  const cached = cache.get(id);
  let e = cached && cached.e;
  if (!e && thumb) { try { e = await embedImage(await RawImage.read(thumb)); } catch (_) {} }
  if (!e) return;
  const list = vote === 'down' ? profile.disliked : profile.liked;
  list.push(e);
  if (list.length > MAX_PROFILE) list.shift();
  saveProfile();
}

/* ---------- DJ: BPM/Key глав через sandboxed iframe -----------
   essentia (embind) при инициализации делает new Function() → MV3-CSP
   offscreen (без 'unsafe-eval') это режет. Поэтому essentia крутится в
   SANDBOX-странице (essentia-sandbox.html, у неё CSP с unsafe-eval).
   Offscreen — реле: создаёт скрытый iframe, шлёт wasm+PCM через postMessage
   (transfer работает), получает {bpm,key} обратно. */
let djFrame = null, djFrameReady = null;
const djPending = new Map();
let djReq = 0;

function b64ToF32(b64) {
  const bin = atob(b64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return new Float32Array(u8.buffer);
}

function ensureDjFrame() {
  if (djFrameReady) return djFrameReady;
  djFrameReady = (async () => {
    const wasmBin = await fetch(chrome.runtime.getURL('lib/essentia-wasm.web.wasm')).then((r) => r.arrayBuffer());
    return await new Promise((resolve, reject) => {
      let inited = false;
      window.addEventListener('message', (e) => {
        const m = e.data; if (!m || !m.type) return;
        if (m.type === 'frame-ready' && !inited) {
          inited = true;
          djFrame.contentWindow.postMessage({ type: 'init', wasmBinary: wasmBin }, '*', [wasmBin]);
        } else if (m.type === 'ready') { resolve(); }
        else if (m.type === 'init-error') { reject(new Error(m.message)); }
        else if (m.type === 'result') {
          const p = djPending.get(m.id); if (!p) return; djPending.delete(m.id);
          m.error ? p.reject(new Error(m.error)) : p.resolve(m.result);
        }
      });
      djFrame = document.createElement('iframe');
      djFrame.style.display = 'none';
      djFrame.src = chrome.runtime.getURL('essentia-sandbox.html');
      document.body.appendChild(djFrame);
    });
  })().catch((e) => { djFrameReady = null; throw e; });
  return djFrameReady;
}

async function djAnalyze(b64) {
  await ensureDjFrame();
  const pcm = b64ToF32(b64);                 // моно @44100
  const id = ++djReq;
  return await new Promise((resolve, reject) => {
    djPending.set(id, { resolve, reject });
    djFrame.contentWindow.postMessage({ type: 'analyze', id, pcm }, '*', [pcm.buffer]);
  });
}

chrome.runtime.onMessage.addListener((msg, _s, send) => {
  if (!msg || msg.target !== 'offscreen') return false;
  if (msg.type === 'status') { send({ status }); return false; }
  if (msg.type === 'djAnalyze') {
    djAnalyze(msg.pcm).then((r) => send(r)).catch((e) => send({ error: String((e && e.message) || e) }));
    return true;
  }
  if (msg.type === 'warmup') { getEngines().then(() => send({ status })).catch(() => send({ status })); return true; }
  if (msg.type === 'classify') {
    classifyItems(msg.items).then((v) => send({ verdicts: v })).catch((e) => send({ error: String((e && e.message) || e) }));
    return true;
  }
  if (msg.type === 'feedback') {
    addFeedback(msg.id, msg.thumb, msg.vote)
      .then(() => send({ ok: true, liked: profile.liked.length, disliked: profile.disliked.length }))
      .catch(() => send({ ok: false }));
    return true;
  }
  if (msg.type === 'resetTaste') {
    profile = { liked: [], disliked: [] }; saveProfile(); cache.clear();
    send({ ok: true, liked: 0, disliked: 0 });
    return false;
  }
  return false;
});

chrome.runtime.sendMessage({ type: 'llm-status', status }).catch(() => {});
