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
  trackDeadband: 0.08, // shifts below this (grid px) are sensor noise – keeps marks from drifting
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
  minConfidence: 55,            // lines below this are not used for the text
  keepConfidence: 60,           // lines below this are not added to the text
  goodConfidence: 80,           // a line read at least this well counts as "read for sure" (green)
  upgradeMargin: 4,             // a re-read this much better replaces the stored reading
  markMinConfidence: 20,        // weaker detections are not even marked (noise, pictures)
};

/** Line de-duplication and page detection. */
export const TEXT = {
  minLinesPerFrame: 1,          // fewer usable lines → "no text in view" (pause hides unwanted text)
  similarity: 0.82,             // fuzzy match threshold for "same line" (tolerates OCR typos)
  containment: 0.85,            // share of trigrams that makes a line a fragment of another
  fragmentMinLen: 12,           // lines shorter than this are never treated as fragments
  globalMinLen: 20,             // lines at least this long are checked against the whole book;
                                // shorter ones only against the current and previous page
  newPageRatio: 0.25,           // fewer known lines than this → a new page started
  newPageMinLines: 4,
  stableRounds: 2,              // OCR rounds without new lines → page captured
  edgeMarginX: 0.006,           // lines touching the left/right frame edge are cut off → ignored
  edgeMarginY: 0.004,           // same for top/bottom
};

/** PDF export: jsPDF + the Crimson Text book typeface, all pinned and integrity-checked. */
const FONTS = 'https://cdn.jsdelivr.net/gh/google/fonts@9710da1eacb3be272583c3224dcb70f9da6eadbb/ofl/crimsontext/';
export const PDF = {
  script: {
    src: CDN + 'jspdf@4.2.1/dist/jspdf.umd.min.js',
    integrity: 'sha384-qovJwSBbRDPP5cEjCp8S0UP66wrvnjaa60XMOGzTNanrThcrGfXfnZkvgY8N1KT3',
  },
  fonts: {
    normal: { url: FONTS + 'CrimsonText-Regular.ttf', integrity: 'sha384-bi7gkn19BmsUG1vzSQB/faBt5hA618739OrRg2L3i69Ww5iots978onrRa0hfVzT' },
    italic: { url: FONTS + 'CrimsonText-Italic.ttf', integrity: 'sha384-DpB7baxQa7E+kzq/dOd1sUAxZEWhRsSt9PjQLJpc5Db2WkefeRNRYEBhPpUOGMu5' },
    bold: { url: FONTS + 'CrimsonText-SemiBold.ttf', integrity: 'sha384-1OfjjEvy4JtmLvGmnlnedfg+ol1V2n4nvcmKYU863GRuDJEfx1Fc+WsXNczBIHvB' },
  },
};

export const STORAGE_KEY = 'bookscanner:v1';
export const PDF_PREFS_KEY = 'bookscanner:pdf';
export const LEGACY_STORAGE_KEY = 'scan';
