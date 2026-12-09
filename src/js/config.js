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
  // live-mark tracking (anchor registration on the motion grid)
  trackResMax: 0.6,    // match residual / contrast above this → page not found in the live image
  trackWideR: 16,      // re-acquire search radius in grid px (≈ a quarter of the frame)
  trackMinOverlap: 0.45, // minimum overlap of anchor and live frame for a valid match
};

/** Shown in the header – lets you verify which version the phone is running. */
export const APP_VERSION = '0.5.1';

/** Tesseract.js – every asset pinned to an exact version (main script is SRI-checked in index.html). */
const CDN = 'https://cdn.jsdelivr.net/npm/';
export const OCR = {
  oem: 1,                       // LSTM engine only
  assets: {
    workerPath: CDN + 'tesseract.js@7.0.0/dist/worker.min.js',
    corePath: CDN + 'tesseract.js-core@7.0.0',
    // All language models in one directory at a pinned commit (byte-identical to the
    // @tesseract.js-data npm packages), so any language combination loads from one path.
    langPath: 'https://cdn.jsdelivr.net/gh/naptha/tessdata@806cd9adc8c6e8abc11c782db1818c990576bebc/4.0.0_best_int',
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

/**
 * Recognition languages (Tesseract models). Several can be combined – every extra language makes
 * OCR slower, so the choice is limited to MAX_LANGUAGES. Each model is downloaded once (≈1–4 MB).
 */
export const LANGUAGES = [
  { code: 'eng', name: 'English', bcp: 'en' },
  { code: 'deu', name: 'Deutsch', bcp: 'de' },
  { code: 'fra', name: 'Français', bcp: 'fr' },
  { code: 'spa', name: 'Español', bcp: 'es' },
  { code: 'ita', name: 'Italiano', bcp: 'it' },
  { code: 'por', name: 'Português', bcp: 'pt' },
  { code: 'nld', name: 'Nederlands', bcp: 'nl' },
  { code: 'cat', name: 'Català', bcp: 'ca' },
  { code: 'pol', name: 'Polski', bcp: 'pl' },
  { code: 'ces', name: 'Čeština', bcp: 'cs' },
  { code: 'slk', name: 'Slovenčina', bcp: 'sk' },
  { code: 'slv', name: 'Slovenščina', bcp: 'sl' },
  { code: 'hrv', name: 'Hrvatski', bcp: 'hr' },
  { code: 'hun', name: 'Magyar', bcp: 'hu' },
  { code: 'ron', name: 'Română', bcp: 'ro' },
  { code: 'tur', name: 'Türkçe', bcp: 'tr' },
  { code: 'swe', name: 'Svenska', bcp: 'sv' },
  { code: 'dan', name: 'Dansk', bcp: 'da' },
  { code: 'nor', name: 'Norsk', bcp: 'no', alt: ['nb', 'nn'] },
  { code: 'fin', name: 'Suomi', bcp: 'fi' },
  { code: 'est', name: 'Eesti', bcp: 'et' },
  { code: 'lav', name: 'Latviešu', bcp: 'lv' },
  { code: 'lit', name: 'Lietuvių', bcp: 'lt' },
  { code: 'rus', name: 'Русский', bcp: 'ru' },
  { code: 'ukr', name: 'Українська', bcp: 'uk' },
  { code: 'ell', name: 'Ελληνικά', bcp: 'el' },
  { code: 'vie', name: 'Tiếng Việt', bcp: 'vi' },
];
export const MAX_LANGUAGES = 3;
export const LANG_PREFS_KEY = 'bookscanner:langs';

/**
 * PDF export: jsPDF + book typefaces, all pinned and integrity-checked.
 * Crimson Text (small) is used when it has every character of the text; otherwise Gentium Book Plus,
 * which also covers Latin Extended, Vietnamese, Greek and Cyrillic.
 */
const GF = 'https://cdn.jsdelivr.net/gh/google/fonts@9710da1eacb3be272583c3224dcb70f9da6eadbb/ofl/';
export const PDF = {
  script: {
    src: CDN + 'jspdf@4.2.1/dist/jspdf.umd.min.js',
    integrity: 'sha384-qovJwSBbRDPP5cEjCp8S0UP66wrvnjaa60XMOGzTNanrThcrGfXfnZkvgY8N1KT3',
  },
  families: {
    crimson: {
      normal: { url: GF + 'crimsontext/CrimsonText-Regular.ttf', integrity: 'sha384-bi7gkn19BmsUG1vzSQB/faBt5hA618739OrRg2L3i69Ww5iots978onrRa0hfVzT' },
      italic: { url: GF + 'crimsontext/CrimsonText-Italic.ttf', integrity: 'sha384-DpB7baxQa7E+kzq/dOd1sUAxZEWhRsSt9PjQLJpc5Db2WkefeRNRYEBhPpUOGMu5' },
      bold: { url: GF + 'crimsontext/CrimsonText-SemiBold.ttf', integrity: 'sha384-1OfjjEvy4JtmLvGmnlnedfg+ol1V2n4nvcmKYU863GRuDJEfx1Fc+WsXNczBIHvB' },
    },
    gentium: {
      normal: { url: GF + 'gentiumbookplus/GentiumBookPlus-Regular.ttf', integrity: 'sha384-8zv+MutAqS4LXx9yr/JAcqCJAdX5c9OpKEvGcTM5q5rrnveVzpsPIfcxDAJyQstt' },
      italic: { url: GF + 'gentiumbookplus/GentiumBookPlus-Italic.ttf', integrity: 'sha384-QtvO29izy0ITrZSP6eWPxRMeU8q/eBvsvHwmeUVlw6GzwA/N6TTT2WB4S/WzhHBU' },
      bold: { url: GF + 'gentiumbookplus/GentiumBookPlus-Bold.ttf', integrity: 'sha384-F5/xzclYiiyvF8hWm4CHE7G5zNrGa+73Gi2sd9qxL8lMTSPx2oiF2M2ZYNC8+w8N' },
    },
  },
};

export const STORAGE_KEY = 'bookscanner:v1';
export const PDF_PREFS_KEY = 'bookscanner:pdf';
export const LEGACY_STORAGE_KEY = 'scan';
