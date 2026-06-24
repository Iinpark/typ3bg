<div align="center">

# Tacit

**Distraction-free YouTube with a 100% local AI.**

<sub>*tacit* — unspoken, working silently · codename `typ3bg`</sub>

Runs its own CLIP model on **WebGPU**, learns your taste from 👍/👎, pulls **setlists** out of descriptions & comments, and reverse-engineers **DJ sets into BPM + key (Camelot) maps** — all on-device. No cloud, no tracking, no account.

![Manifest V3](https://img.shields.io/badge/Manifest-V3-1a73e8)
![WebGPU](https://img.shields.io/badge/AI-WebGPU%20(local)-19ff6a)
![No cloud](https://img.shields.io/badge/data-100%25%20on--device-success)
![Browser](https://img.shields.io/badge/works%20in-Chrome%20%C2%B7%20Edge%20%C2%B7%20Brave%20%C2%B7%20Arc-555)
![License](https://img.shields.io/badge/license-AGPL--3.0-orange)

<br/>

![Tacit — live setlist with BPM and key](docs/setlist-hud.png)

</div>

---

## ✨ What it is

YouTube’s value isn’t a property of a video — it’s a property of *your* goal. So this extension doesn’t guess your intent; it separates **what you chose** (search, subscriptions, channels, playlists, music) from **what the algorithm pushed** (recommendations, autoplay, Shorts, end-cards) — and lets you filter the home feed with a **local vision model** instead of yet another cloud service.

Then it goes further: it reads the structure of what you’re watching. Live-set timecodes become a clickable chapter map, and for DJ sets it analyzes the audio in-browser to show the **BPM and musical key of every track** — turning any set into a study tool.

> **It’s a W8 in a Passat.** From the outside it’s just another distraction blocker. Pop the hood and there’s a WebGPU neural net reading thumbnails and an in-browser MIR engine reverse-engineering DJ sets by ear — no cloud, no server, the whole drivetrain on your machine.

## 📸 Screenshots

The **“HUD” theme** (shown above) auto-tints to the cover art. Each chapter shows `BPM · Camelot`, and the key token turns **green** when the transition from the previous track is harmonically smooth, **amber** when it’s an energy jump — so you can read a set’s mixing strategy at a glance.

There’s also a **“Telemetry” theme** — a broadcast-style arc you scroll *along the curve*, with the playhead pinned at the center:

![Setlist · Telemetry theme](docs/setlist-telemetry.png)

## 🎛️ Features

**Cut the noise** — per-toggle in the popup:
- Recommendations feed (4 modes, below), related sidebar, Shorts everywhere, end-screen cards, info-cards, hover-autoplay, notification badge, live chat, merch shelves, autoplay-next.
- **OLED mode** — true-black background over YouTube’s dark theme.
- Search, subscriptions, channel pages, playlists and `music.youtube.com` are never touched.

**Home feed — four modes:**
- **Hide** — empty home.
- **AI** *(default)* — a local **CLIP** model reads each *thumbnail*, filters out clickbait, and learns what you like from your 👍/👎.
- **List** — keep only videos matching an allow-list of channels/words.
- **Show** — untouched feed.

**Taste learning** — hover a tile → 👍/👎. A 👎 adds the thumbnail’s embedding to a “dislike” profile and visually-similar thumbnails fade out. The profile lives in local storage; nothing is uploaded.

**Setlists & chapters** — on any `/watch` page, extracts song timecodes from the description, or (if absent) from the **comments** via YouTube’s internal API, and renders a chapter map under the player. Click = seek.

**DJ analysis** *(for sets)* — measures **BPM** and **key (Camelot)** of each chapter locally from the audio, caches it per-video, and highlights harmonic vs energy transitions. See [How it works](#-how-it-works).

## 🚀 Install (developer mode)

1. Clone / download this repo.
2. Open `chrome://extensions` (or `arc://extensions`, `edge://extensions`) → enable **Developer mode**.
3. **Load unpacked** → select the project folder.
4. Open YouTube. Click the toolbar icon for settings.
5. *(AI mode)* In the popup, hit **“Enable / download model”** — CLIP weights (~600 MB) download once and cache. Needs a WebGPU-capable browser.

Changes apply to open tabs immediately.

## 🧠 How it works

A Manifest V3 extension with no remote code — all ML libraries are self-hosted; only model *weights* and thumbnails are fetched.

```mermaid
flowchart LR
  CS[content script<br/>page world] -->|titles, thumbs| BG[service worker<br/>router]
  BG --> OFF[offscreen document<br/>WebGPU]
  OFF -->|CLIP zero-shot + embeddings| BG
  SL[setlist.js<br/>page world] -->|/watch HTML + innertube| SL
  SL -->|captured PCM b64| BG
  BG --> OFF
  OFF -->|postMessage + transfer| SB[sandboxed iframe<br/>essentia.js / WASM]
  SB -->|BPM + key| OFF
```

**1 · Intent layer.** Boolean options toggle classes on `<html>`; CSS does the hiding. Cheap, instant, survives SPA navigation.

**2 · AI feed filter.** Service workers have no WebGPU, so the model runs in an **offscreen document**. It runs `Xenova/clip-vit-base-patch16` zero-shot against anchor prompts (clickbait vs. “escape” classes like normal / music / sport) and hides a tile only if the top class is bad *and* P(bait) clears a threshold. A second pipeline embeds each thumbnail for the taste profile (cosine similarity to your 👎). Music is gated out of the model entirely — its flashy covers shouldn’t be judged like clickbait. Verdicts are cached by video id.

**3 · Setlist extraction.** After SPA navigation the inline `ytInitialData` is stale, so it `fetch`es the fresh `/watch?v=` HTML and reads the full `shortDescription`. No timecodes there? It walks the **comments** through the internal `youtubei/v1/next` API (paginated, capped) and picks the comment with the highest timecode density — because the genuinely-useful setlist is usually buried far below “Top comments”.

**4 · DJ BPM/key.** The hard one:
- Taps the player’s `<video>` via the Web Audio API (`createMediaElementSource`) — this returns *real* PCM because YouTube’s MSE stream is a same-origin `blob:` URL, so it isn’t CORS-tainted.
- Captures ~15 s from a clean window of each chapter (past the mix-in), resamples to 44.1 kHz, and hands it off for analysis.
- **essentia.js** computes BPM (`RhythmExtractor2013` + `PercivalBpmEstimator`) and key (`KeyExtractor`, `edma` profile, mapped to Camelot).
- Results are cached in local storage per video, so re-watching is instant and a personal “track → BPM/key” library builds up over time.

### 🛠️ Engineering notes (a.k.a. the CSP war)

The interesting part was getting heavy, eval-using WASM to run from a content script without remote code:

- **Service worker has no WebGPU** → ML lives in an *offscreen document*.
- **essentia.js uses embind** (`new Function` at init) → MV3’s `extension_pages` CSP forbids `unsafe-eval`, which can’t even be added in MV3 → solved by running essentia inside a **sandboxed page** (its own CSP *does* allow eval), with the offscreen doc relaying audio to it.
- **Content scripts can’t spawn the worker directly** — YouTube’s CSP blocks `blob:` workers, and a `chrome-extension://` worker is cross-origin to the page; even cross-origin `importScripts` is blocked → audio is relayed through the offscreen document instead.
- **`chrome.runtime` messaging can’t transfer buffers** → PCM crosses that hop as base64; the offscreen↔sandbox hop uses real `postMessage` transferables.

None of this needs a server. It all runs on the user’s machine, in any WebGPU browser — **including Arc**, which has no official extension-AI story of its own.

## 🔒 Privacy

Everything is local. Classification, embeddings and audio analysis happen on-device; your taste profile and BPM/key cache live in `chrome.storage` and never leave the browser. The only network requests are: model weights (Hugging Face), thumbnails (`i.ytimg.com`), and — for setlists — YouTube’s own comment API. No titles, history, or analytics are sent anywhere.

## 🌐 Compatibility

| Feature | Requirement |
|---|---|
| Hiding, modes, lists, toggles, OLED | Any Chromium browser (Chrome, Edge, Brave, Opera, Vivaldi, **Arc**) |
| AI feed filter | **WebGPU** |
| DJ BPM/key analysis | Web Audio + WASM (no WebGPU needed) |

Firefox / Safari are not supported (different extension platform).

## 🧰 Tech stack

Manifest V3 · vanilla JS (no framework) · WebGPU · [Transformers.js](https://github.com/huggingface/transformers.js) + ONNX Runtime Web (CLIP) · [essentia.js](https://essentia.upf.edu/essentiajs.html) (BPM/key, WASM) · offscreen documents · sandboxed pages · Web Audio API · YouTube innertube.

## 🗺️ Roadmap / known limits

- Key detection is the softer signal (relative major/minor is ambiguous for *all* detectors) — the Camelot *number* is the reliable part.
- Audio capture uses the deprecated `ScriptProcessorNode`; migrating to `AudioWorklet` is a planned cleanup.
- YouTube changes its markup often — selectors and innertube parsing need occasional upkeep.

## 📄 License

**AGPL-3.0**, because it bundles **essentia.js** (AGPL-3.0). Other bundled deps: Transformers.js (Apache-2.0), ONNX Runtime Web (MIT). CLIP weights are downloaded at runtime from Hugging Face.
