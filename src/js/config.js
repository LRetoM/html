/**
 * Central configuration. Every tunable value lives here.
 * Open the app with `?debug` to see live stabilizer/OCR values while tuning.
 */

export const DEBUG = new URLSearchParams(location.search).has('debug');

/** Camera request (ideal values – the browser picks the closest the device supports). */
export const CAMERA = {
  width: 1920,
  height: 1080,
  frameRate: 30,
};

/** Software stabilizer: motion estimation + hysteresis + sharpest-frame selection. */
export const STABILIZER = {
  sampleMs: 66,        // motion sampling interval (~15 fps)
  searchR: 3,          // shift search radius in motion-grid pixels
  emaA: 0.35,          // smoothing factor for motion
  steadyBelow: 0.6,    // smoothed motion below this (grid px / 100 ms) → may become steady
  movingAbove: 1.6,    // smoothed motion above this → moving
  settleMs: 250,       // motion must stay below `steadyBelow` this long to count as steady
  relResMax: 0.75,     // match residual / contrast above this → view changed (fast move)
  bigMotion: 4,        // motion value used when the shift could not be measured
  windowMs: 450,       // collect frames this long while steady, then OCR the sharpest one
  minFrames: 4,        // … and at least this many frames
  nagMs: 900,          // show the "hold steady" hint only after moving this long
  maxSide: 2560,       // safety cap for the OCR frame size (1920×1080 passes unchanged)
};

/** Tesseract.js – every asset pinned to an exact version (main script is SRI-checked in index.html). */
const CDN = 'https://cdn.jsdelivr.net/npm/';
export const OCR = {
  lang: 'eng',
  oem: 1,                       // LSTM engine only
  assets: {
    workerPath: CDN + 'tesseract.js@7.0.0/dist/worker.min.js',
    corePath: CDN + 'tesseract.js-core@7.0.0',
    langPath: CDN + '@tesseract.js-data/eng@1.0.0/4.0.0_best_int',
  },
  minConfidence: 55,            // lines below this are ignored completely
  keepConfidence: 60,           // lines below this are not added to the text
};

/** Line de-duplication and page detection. */
export const TEXT = {
  minLinesPerFrame: 3,          // fewer usable lines → "no text in view"
  similarity: 0.82,             // fuzzy match threshold for "same line"
  crossPageMinLen: 14,          // long lines are also matched against the previous page
  newPageRatio: 0.25,           // fewer known lines than this → a new page started
  newPageMinLines: 4,
  stableRounds: 2,              // OCR rounds without new lines → page captured
};

export const STORAGE_KEY = 'bookscanner:v1';
export const LEGACY_STORAGE_KEY = 'scan';
