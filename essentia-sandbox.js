'use strict';

/* ============================================================
   essentia-sandbox — считает BPM/Key в sandbox-странице (там CSP
   разрешает 'unsafe-eval', нужный embind'у essentia).

   Протокол (postMessage с offscreen-родителем):
   ← {type:'init', wasmBinary}  → инициализируем essentia, шлём {type:'ready'}
   ← {type:'analyze', id, pcm}  → считаем, шлём {type:'result', id, result|error}
   EssentiaWASM/Essentia — глобалы из классических скриптов в .html.
   ============================================================ */

let essentia = null, ready = null;
function delVec(v) { if (v && typeof v.delete === 'function') v.delete(); }

function analyze(pcm) {                       // pcm — Float32Array моно @44100
  let vec, re = null;
  try {
    vec = essentia.arrayToVector(pcm);
    re = essentia.RhythmExtractor2013(vec, 208, 'multifeature', 40);              // BPM + confidence
    const pe = essentia.PercivalBpmEstimator(vec, 1024, 2048, 128, 128, 210, 50, 44100);
    const ke = essentia.KeyExtractor(vec, true, 4096, 4096, 12, 3500, 60, 25, 0.2, 'edma', 44100, 0.0001, 440, 'cosine', 'hann');
    return {
      rhythmBpm: Math.round(re.bpm * 10) / 10,
      rhythmConf: Math.round((re.confidence || 0) * 100) / 100,
      percivalBpm: Math.round(pe.bpm * 10) / 10,
      key: ke.key, scale: ke.scale, strength: Math.round((ke.strength || 0) * 100) / 100,
    };
  } finally {
    if (re) { delVec(re.ticks); delVec(re.estimates); delVec(re.bpmIntervals); }
    delVec(vec);                              // обязательно: иначе течёт WASM-память
  }
}

window.addEventListener('message', (e) => {
  const m = e.data; if (!m || !m.type) return;

  if (m.type === 'init') {
    ready = EssentiaWASM({ wasmBinary: m.wasmBinary })
      .then((w) => { essentia = new Essentia(w); parent.postMessage({ type: 'ready' }, '*'); })
      .catch((err) => parent.postMessage({ type: 'init-error', message: String((err && err.message) || err) }, '*'));
    return;
  }

  if (m.type === 'analyze') {
    Promise.resolve(ready).then(() => {
      if (!essentia) throw new Error('essentia не готова');
      parent.postMessage({ type: 'result', id: m.id, result: analyze(m.pcm) }, '*');
    }).catch((err) => parent.postMessage({ type: 'result', id: m.id, error: String((err && err.message) || err) }, '*'));
    return;
  }
});

parent.postMessage({ type: 'frame-ready' }, '*');   // готовы принять init
