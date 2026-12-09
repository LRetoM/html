import { OCR, TEXT, LANGUAGES, MAX_LANGUAGES, LANG_PREFS_KEY } from './config.js?v=0.7.0';

/*
 * OCR with Tesseract.js.
 *  - A small pool of engines: on phones with 4+ cores two engines read the upper and lower half of
 *    a frame in parallel (strips overlap; each line is taken from the strip that holds its centre),
 *    which shortens the time until the marks appear.
 *  - Frames are handed over as plain 8-bit grayscale (PGM) – no PNG compression on the main thread.
 */

let pool = [];                 // Tesseract workers for `poolLangs`
let poolLangs = '';
let loading = null;            // { langs, promise }
let wanted = loadLanguagePrefs().join('+');
let abortRunning = null;       // rejects the OCR pass in flight (a terminated worker never answers)

const STEP_LABELS = [
  [/core/i, 'Loading OCR engine'],
  [/traineddata|language/i, 'Loading language data'],
  [/initiali/i, 'Starting OCR'],
];

const poolSize = () => (OCR.workers === 'auto'
  ? ((navigator.hardwareConcurrency || 2) >= 4 ? 2 : 1)
  : Math.max(1, Math.min(2, Number(OCR.workers) || 1)));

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

/** Changes the recognition languages; the next OCR pass uses them (the models are reloaded). */
export function setLanguages(codes) {
  const list = codes.filter(c => LANGUAGES.some(l => l.code === c)).slice(0, MAX_LANGUAGES);
  if (!list.length) list.push('eng');
  try { localStorage.setItem(LANG_PREFS_KEY, JSON.stringify(list)); } catch { /* ignore */ }
  const key = list.join('+');
  if (key === wanted) return false;
  wanted = key;
  if (pool.length && poolLangs !== wanted) {
    const old = pool;
    pool = []; poolLangs = '';
    abortRunning?.();
    old.forEach(w => w.terminate().catch(() => {}));
  }
  return true;
}

export function engineCount() { return pool.length || poolSize(); }

// ---------- engines ----------

/**
 * Loads the Tesseract engines for the chosen languages (cached afterwards; language data is cached
 * in IndexedDB by Tesseract, so only the first start downloads it).
 * @param {(label: string, progress: number) => void} [onProgress]
 */
export function loadOcr(onProgress) {
  if (pool.length && poolLangs === wanted) return Promise.resolve(pool);
  if (loading && loading.langs === wanted) return loading.promise;
  if (typeof window.Tesseract === 'undefined') {
    return Promise.reject(new Error('Text recognition could not be loaded. Check your connection and reload.'));
  }
  const langs = wanted;
  const make = (report) => window.Tesseract.createWorker(langs, OCR.oem, {
    ...OCR.assets,
    logger: m => {
      if (!report || !onProgress || typeof m?.progress !== 'number') return;
      const hit = STEP_LABELS.find(([re]) => re.test(m.status || ''));
      if (hit) onProgress(hit[1], m.progress);
    },
  });
  // first engine reports progress; the second starts when the language data is cached
  const promise = make(true).then(async first => {
    const workers = [first];
    if (poolSize() > 1) {
      try { workers.push(await make(false)); } catch (e) { console.info('[ocr] second engine unavailable', e); }
    }
    if (langs !== wanted) { workers.forEach(w => w.terminate().catch(() => {})); return loadOcr(onProgress); }
    pool = workers; poolLangs = langs;
    return pool;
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
 * @property {number} col     column (0/1) for two-column views such as a book spread
 */

const LETTER = /\p{L}/gu;
const NON_ALNUM = /[^\p{L}\p{N}]/gu;

let work = null;                // scratch canvas for the scaled region

/** Region of a canvas (rows y0…y1, scaled) → 8-bit grayscale pixels. */
function grayRegion(canvas, y0, y1, scale) {
  const W = Math.max(1, Math.round(canvas.width * scale)), H = Math.max(1, Math.round((y1 - y0) * scale));
  work ??= document.createElement('canvas');
  if (work.width !== W || work.height !== H) { work.width = W; work.height = H; }
  const ctx = work.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvas, 0, y0, canvas.width, y1 - y0, 0, 0, W, H);
  const d = ctx.getImageData(0, 0, W, H).data;
  const g = new Uint8Array(W * H);
  for (let i = 0, p = 0; i < g.length; i++, p += 4) g[i] = (d[p] * 77 + d[p + 1] * 150 + d[p + 2] * 29) >> 8;
  return { g, W, H };
}

/** Rows [y0, y0+h) of the gray image as a binary PGM file (read natively by Tesseract/Leptonica). */
function pgm(gray, W, y0, h) {
  const head = new TextEncoder().encode(`P5\n${W} ${h}\n255\n`);
  const out = new Uint8Array(head.length + W * h);
  out.set(head, 0);
  out.set(gray.subarray(y0 * W, (y0 + h) * W), head.length);
  return out;
}

/** Strips for the engines: [{ y0, h, own0, own1 }] – a line belongs to the strip holding its centre. */
function strips(H, n) {
  if (n < 2) return [{ y0: 0, h: H, own0: 0, own1: H }];
  const split = Math.round(H / 2), ov = Math.round(H * OCR.tileOverlap);
  return [
    { y0: 0, h: Math.min(H, split + ov), own0: 0, own1: split },
    { y0: Math.max(0, split - ov), h: H - Math.max(0, split - ov), own0: split, own1: H },
  ];
}

/** Reading order: one column top→bottom, or two columns (e.g. a book spread) left then right. */
function readingOrder(lines, W) {
  const left = lines.filter(l => l.bbox.x1 < W * 0.5).length;
  const right = lines.filter(l => l.bbox.x0 > W * 0.5).length;
  const twoCols = left >= 3 && right >= 3 && (lines.length - left - right) <= lines.length * 0.2;
  for (const l of lines) l.col = twoCols && (l.bbox.x0 + l.bbox.x1) / 2 > W / 2 ? 1 : 0;
  return lines.sort((a, b) => a.col - b.col || a.bbox.y0 - b.bbox.y0);
}

/**
 * Recognizes a frame – or only a horizontal region of it (the part not read yet).
 * Returns every text-like line in reading order – usable ones (`valid`) and weak/blurry ones.
 * Coordinates are always in full-frame pixels. Works for every script of the selected languages.
 *
 * @param {HTMLCanvasElement} canvas
 * @param {{y0?: number, y1?: number, scale?: number}} [opts]
 *   y0/y1: rows to read (an edge inside the frame never counts as "cut off");
 *   scale: < 1 shrinks the image – big print is read much faster at ~38 px line height
 * @returns {Promise<OcrLine[]>}
 */
export async function readLines(canvas, { y0 = 0, y1 = canvas.height, scale = 1 } = {}) {
  const engines = await loadOcr();
  const FW = canvas.width, FH = canvas.height;
  y0 = Math.max(0, Math.floor(y0)); y1 = Math.min(FH, Math.ceil(y1));
  if (y1 - y0 < 8) return [];
  const { g: gray, W, H } = grayRegion(canvas, y0, y1, scale);
  const parts = strips(H, engines.length);

  const aborted = new Promise((_, reject) => {
    abortRunning = () => reject(Object.assign(new Error('OCR restarted'), { name: 'AbortError' }));
  });
  let results;
  try {
    results = await Promise.race([
      Promise.all(parts.map((s, i) => engines[i].recognize(pgm(gray, W, s.y0, s.h), {}, { text: false, blocks: true }))),
      aborted,
    ]);
  } finally {
    abortRunning = null;
  }

  const mx = FW * TEXT.edgeMarginX, my = FH * TEXT.edgeMarginY;
  const topIsEdge = y0 <= 0, bottomIsEdge = y1 >= FH;
  const lines = [];
  results.forEach(({ data }, i) => {
    const s = parts[i];
    for (const block of data.blocks || [])
      for (const para of block.paragraphs || [])
        for (const line of para.lines || []) {
          if (!line.bbox) continue;
          const cyS = (line.bbox.y0 + line.bbox.y1) / 2 + s.y0;
          if (cyS < s.own0 || cyS >= s.own1) continue;                         // belongs to the other strip
          // back to full-frame pixels
          const b = {
            x0: line.bbox.x0 / scale, x1: line.bbox.x1 / scale,
            y0: (line.bbox.y0 + s.y0) / scale + y0, y1: (line.bbox.y1 + s.y0) / scale + y0,
          };
          const h = b.y1 - b.y0, bw = b.x1 - b.x0;
          if (h < FH * 0.004 || h > FH * 0.12 || bw < h * 1.5) continue;       // not shaped like a text line
          const text = line.text.replace(/\s+/g, ' ').trim().normalize('NFC');
          const letters = (text.match(LETTER) || []).length;
          if (line.confidence < OCR.markMinConfidence || !letters) continue; // noise
          const atTop = b.y0 <= y0 + my, atBottom = b.y1 >= y1 - my;
          const cutV = (topIsEdge && atTop) || (bottomIsEdge && atBottom);
          const cutRegion = (!topIsEdge && atTop) || (!bottomIsEdge && atBottom);   // cut by the region only
          const cut = cutV || b.x0 <= mx || b.x1 >= FW - mx;
          const valid = !cut && !cutRegion && line.confidence >= OCR.minConfidence && letters >= 2 &&
            text.replace(NON_ALNUM, '').length >= 3;
          if (cutRegion && !cut) continue;                                     // the other part is read elsewhere
          lines.push({ text, confidence: line.confidence, bbox: b, cut, cutV, valid, height: h });
        }
  });
  return readingOrder(lines, FW);
}
