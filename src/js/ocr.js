import { OCR, TEXT } from './config.js';

let worker = null;
let loading = null;

const STEP_LABELS = [
  [/core/i, 'Loading OCR engine'],
  [/traineddata|language/i, 'Loading language data'],
  [/initiali/i, 'Starting OCR'],
];

/**
 * Loads the Tesseract worker once (cached afterwards; language data is cached in IndexedDB by Tesseract).
 * @param {(label: string, progress: number) => void} [onProgress]
 */
export function loadOcr(onProgress) {
  if (worker) return Promise.resolve(worker);
  if (loading) return loading;
  if (typeof window.Tesseract === 'undefined') {
    return Promise.reject(new Error('Text recognition could not be loaded. Check your connection and reload.'));
  }
  loading = window.Tesseract.createWorker(OCR.lang, OCR.oem, {
    ...OCR.assets,
    logger: m => {
      if (!onProgress || worker || typeof m?.progress !== 'number') return;
      const hit = STEP_LABELS.find(([re]) => re.test(m.status || ''));
      if (hit) onProgress(hit[1], m.progress);
    },
  }).then(w => (worker = w))
    .catch(e => { loading = null; throw e; });
  return loading;
}

/**
 * @typedef {object} OcrLine
 * @property {string} text
 * @property {number} confidence  0…100
 * @property {{x0:number,y0:number,x1:number,y1:number}} bbox  in frame pixels
 * @property {boolean} cut    touches the frame edge → cut off, not fully in view
 * @property {boolean} valid  good enough to be used for the text
 */

/**
 * Recognizes a frame. Returns every text-like line in reading order – usable ones (`valid`) and
 * weak/blurry ones, so the overlay can mark what still needs a better look.
 * @returns {Promise<OcrLine[]>}
 */
export async function readLines(canvas) {
  const { data } = await worker.recognize(canvas, {}, { text: false, blocks: true });
  const W = canvas.width, H = canvas.height;
  const mx = W * TEXT.edgeMarginX, my = H * TEXT.edgeMarginY;
  const lines = [];
  for (const block of data.blocks || [])
    for (const para of block.paragraphs || [])
      for (const line of para.lines || []) {
        const b = line.bbox;
        if (!b) continue;
        const h = b.y1 - b.y0, w = b.x1 - b.x0;
        if (h < H * 0.004 || h > H * 0.12 || w < h * 1.5) continue;           // not shaped like a text line
        const text = line.text.replace(/\s+/g, ' ').trim();
        const letters = (text.match(/[a-z]/gi) || []).length;
        if (line.confidence < OCR.markMinConfidence || !letters) continue;   // noise
        const cut = b.x0 <= mx || b.x1 >= W - mx || b.y0 <= my || b.y1 >= H - my;
        const valid = !cut && line.confidence >= OCR.minConfidence && letters >= 2 &&
          text.replace(/[^a-z0-9]/gi, '').length >= 3;
        lines.push({ text, confidence: line.confidence, bbox: b, cut, valid });
      }
  return lines;
}
