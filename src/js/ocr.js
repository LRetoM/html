import { OCR } from './config.js';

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
 * Recognizes a frame and returns clean, plausible text lines in reading order.
 * @returns {Promise<{text: string, confidence: number}[]>}
 */
export async function readLines(canvas) {
  const { data } = await worker.recognize(canvas, {}, { text: false, blocks: true });
  const lines = [];
  for (const block of data.blocks || [])
    for (const para of block.paragraphs || [])
      for (const line of para.lines || []) {
        const text = line.text.replace(/\s+/g, ' ').trim();
        const letters = (text.match(/[a-z]/gi) || []).length;
        if (line.confidence >= OCR.minConfidence && letters >= 2 && text.replace(/[^a-z0-9]/gi, '').length >= 3) {
          lines.push({ text, confidence: line.confidence });
        }
      }
  return lines;
}
