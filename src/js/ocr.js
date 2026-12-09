import { OCR, TEXT, LANGUAGES, MAX_LANGUAGES, LANG_PREFS_KEY } from './config.js?v=0.5.1';

let worker = null;
let workerLangs = '';
let loading = null;            // { langs, promise }
let wanted = loadLanguagePrefs().join('+');
let abortRunning = null;       // rejects the OCR pass in flight (a terminated worker never answers)

const STEP_LABELS = [
  [/core/i, 'Loading OCR engine'],
  [/traineddata|language/i, 'Loading language data'],
  [/initiali/i, 'Starting OCR'],
];

// ---------- languages ----------

/** Saved choice, or a sensible default from the browser languages (always incl. English). */
function loadLanguagePrefs() {
  try {
    const saved = JSON.parse(localStorage.getItem(LANG_PREFS_KEY) || 'null');
    const valid = Array.isArray(saved) ? saved.filter(c => LANGUAGES.some(l => l.code === c)) : [];
    if (valid.length) return valid.slice(0, MAX_LANGUAGES);
  } catch { /* ignore */ }
  const codes = [];
  for (const tag of navigator.languages || [navigator.language || 'en']) {
    const base = String(tag).toLowerCase().split('-')[0];
    const hit = LANGUAGES.find(l => l.bcp === base || l.alt?.includes(base));
    if (hit && !codes.includes(hit.code)) codes.push(hit.code);
  }
  if (!codes.includes('eng')) codes.push('eng');
  return codes.slice(0, 2);
}

export function getLanguages() { return wanted.split('+'); }

/** Changes the recognition languages; the next OCR pass uses them (the model is reloaded). */
export function setLanguages(codes) {
  const list = codes.filter(c => LANGUAGES.some(l => l.code === c)).slice(0, MAX_LANGUAGES);
  if (!list.length) list.push('eng');
  try { localStorage.setItem(LANG_PREFS_KEY, JSON.stringify(list)); } catch { /* ignore */ }
  const key = list.join('+');
  if (key === wanted) return false;
  wanted = key;
  if (worker && workerLangs !== wanted) {
    const old = worker;
    worker = null; workerLangs = '';
    abortRunning?.();
    old.terminate().catch(() => {});
  }
  return true;
}

// ---------- engine ----------

/**
 * Loads the Tesseract worker for the chosen languages (cached afterwards; language data is
 * cached in IndexedDB by Tesseract).
 * @param {(label: string, progress: number) => void} [onProgress]
 */
export function loadOcr(onProgress) {
  if (worker && workerLangs === wanted) return Promise.resolve(worker);
  if (loading && loading.langs === wanted) return loading.promise;
  if (typeof window.Tesseract === 'undefined') {
    return Promise.reject(new Error('Text recognition could not be loaded. Check your connection and reload.'));
  }
  const langs = wanted;
  const promise = window.Tesseract.createWorker(langs, OCR.oem, {
    ...OCR.assets,
    logger: m => {
      if (!onProgress || typeof m?.progress !== 'number') return;
      const hit = STEP_LABELS.find(([re]) => re.test(m.status || ''));
      if (hit) onProgress(hit[1], m.progress);
    },
  }).then(w => {
    if (langs !== wanted) { w.terminate().catch(() => {}); return loadOcr(onProgress); }   // changed meanwhile
    worker = w; workerLangs = langs;
    return w;
  }).finally(() => { if (loading?.promise === promise) loading = null; });
  loading = { langs, promise };
  return promise;
}

/**
 * @typedef {object} OcrLine
 * @property {string} text
 * @property {number} confidence  0…100
 * @property {{x0:number,y0:number,x1:number,y1:number}} bbox  in frame pixels
 * @property {boolean} cut    touches the frame edge → cut off, not fully in view
 * @property {boolean} cutV   touches the top/bottom edge → part of the page is outside the image
 * @property {boolean} valid  good enough to be used for the text
 */

const LETTER = /\p{L}/gu;
const NON_ALNUM = /[^\p{L}\p{N}]/gu;

/**
 * Recognizes a frame. Returns every text-like line in reading order – usable ones (`valid`) and
 * weak/blurry ones, so the overlay can mark what still needs a better look.
 * Works for every script of the selected languages (Unicode letter classes, NFC-normalised text).
 * @returns {Promise<OcrLine[]>}
 */
export async function readLines(canvas) {
  const w = await loadOcr();
  const aborted = new Promise((_, reject) => {
    abortRunning = () => reject(Object.assign(new Error('OCR restarted'), { name: 'AbortError' }));
  });
  let data;
  try {
    ({ data } = await Promise.race([w.recognize(canvas, {}, { text: false, blocks: true }), aborted]));
  } finally {
    abortRunning = null;
  }
  const W = canvas.width, H = canvas.height;
  const mx = W * TEXT.edgeMarginX, my = H * TEXT.edgeMarginY;
  const lines = [];
  for (const block of data.blocks || [])
    for (const para of block.paragraphs || [])
      for (const line of para.lines || []) {
        const b = line.bbox;
        if (!b) continue;
        const h = b.y1 - b.y0, bw = b.x1 - b.x0;
        if (h < H * 0.004 || h > H * 0.12 || bw < h * 1.5) continue;          // not shaped like a text line
        const text = line.text.replace(/\s+/g, ' ').trim().normalize('NFC');
        const letters = (text.match(LETTER) || []).length;
        if (line.confidence < OCR.markMinConfidence || !letters) continue;  // noise
        const cutV = b.y0 <= my || b.y1 >= H - my;
        const cut = cutV || b.x0 <= mx || b.x1 >= W - mx;
        const valid = !cut && line.confidence >= OCR.minConfidence && letters >= 2 &&
          text.replace(NON_ALNUM, '').length >= 3;
        lines.push({ text, confidence: line.confidence, bbox: b, cut, cutV, valid });
      }
  return lines;
}
