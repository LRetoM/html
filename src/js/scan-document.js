import { OCR, TEXT, STORAGE_KEY, LEGACY_STORAGE_KEY } from './config.js';

export const normalize = s => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Normalised Levenshtein similarity (0…1) with an early exit for very different lengths. */
export function similarity(a, b) {
  if (a === b) return 1;
  const la = a.length, lb = b.length, mx = Math.max(la, lb);
  if (!mx || Math.abs(la - lb) > mx * 0.25) return 0;
  let prev = new Uint16Array(lb + 1), cur = new Uint16Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    cur[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const sub = prev[j - 1] + (ca === b.charCodeAt(j - 1) ? 0 : 1);
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, sub);
    }
    [prev, cur] = [cur, prev];
  }
  return 1 - prev[lb] / mx;
}

const knownIn = (keys, k) => keys.some(x => similarity(x, k) >= TEXT.similarity);
const makePage = (lines = []) => ({ lines, keys: lines.map(normalize) });
const pageHeader = n => `— Page ${n} —`;
const HEADER_RE = /^— Page \d+ —$/gm;

/**
 * The scanned text: pages of de-duplicated lines, plus optional manual edits.
 *
 * Manual edits are preserved: once the user edits the text, that text is kept as-is and lines
 * scanned afterwards are appended below it.
 */
export class ScanDocument {
  constructor() {
    this.pages = [];
    this.edit = null;          // { text, marks: number[] } – marks = line count per page at edit time
    this.unchanged = 0;
  }

  get isEmpty() { return this.pages.length === 0 && !this.edit?.text; }

  /** Only the current and the previous page are checked → constant cost, however long the book. */
  #isKnown(k, cur, prev) {
    return (cur && knownIn(cur.keys, k)) || (k.length >= TEXT.crossPageMinLen && prev && knownIn(prev.keys, k));
  }

  /**
   * Adds recognized lines.
   * @returns {{kind: 'empty'|'added'|'captured'|'same', added?: number, page?: number}}
   */
  ingest(found) {
    if (found.length < TEXT.minLinesPerFrame) { this.unchanged = 0; return { kind: 'empty' }; }

    let cur = this.pages[this.pages.length - 1];
    let prev = this.pages[this.pages.length - 2];
    const known = found.filter(l => this.#isKnown(normalize(l.text), cur, prev)).length;

    let fresh = null;          // a new page is only kept if it actually receives lines
    if (!cur || (cur.lines.length >= 3 && known / found.length < TEXT.newPageRatio && found.length >= TEXT.newPageMinLines)) {
      prev = cur; cur = fresh = makePage();
    }
    let added = 0;
    for (const l of found) {
      if (l.confidence < OCR.keepConfidence) continue;
      const k = normalize(l.text);
      if (this.#isKnown(k, cur, prev)) continue;
      cur.lines.push(l.text); cur.keys.push(k);
      added++;
    }
    if (added) {
      if (fresh) this.pages.push(fresh);
      this.unchanged = 0;
      this.save();
      return { kind: 'added', added, page: this.pages.length };
    }
    this.unchanged++;
    return { kind: this.unchanged === TEXT.stableRounds ? 'captured' : 'same' };
  }

  toText(join = false) {
    const fmt = lines => {
      const t = lines.join('\n');
      return join ? t.replace(/-\n(?=[a-z])/g, '').replace(/\n/g, ' ') : t;
    };
    if (!this.edit) {
      return this.pages.map((p, i) => pageHeader(i + 1) + '\n' + fmt(p.lines)).join('\n\n');
    }
    const { text, marks } = this.edit;
    const tail = [];
    this.pages.forEach((p, i) => {
      const existed = i < marks.length;
      const lines = p.lines.slice(existed ? marks[i] : 0);
      if (lines.length) tail.push(existed ? fmt(lines) : pageHeader(i + 1) + '\n' + fmt(lines));
    });
    if (!tail.length) return text;
    return (text.trim() ? text.replace(/\s+$/, '') + '\n\n' : '') + tail.join('\n\n');
  }

  stats(text) {
    const words = text.replace(HEADER_RE, '').split(/\s+/).filter(w => /[a-z]/i.test(w)).length;
    return { pages: this.pages.length, words };
  }

  /** Records a manual edit of the full text. */
  setManualText(text) {
    this.edit = { text, marks: this.pages.map(p => p.lines.length) };
    this.saveSoon();
  }

  /** @returns {string} snapshot for undo */
  clear() {
    const snapshot = this.serialize();
    this.pages = []; this.edit = null; this.unchanged = 0;
    this.save();
    return snapshot;
  }

  restore(snapshot) {
    this.#apply(JSON.parse(snapshot));
    this.save();
  }

  // ---------- persistence ----------

  serialize() {
    return JSON.stringify({ v: 1, pages: this.pages.map(p => p.lines), edit: this.edit });
  }

  save() {
    clearTimeout(this.saveTimer);
    try { localStorage.setItem(STORAGE_KEY, this.serialize()); } catch { /* storage full / private mode */ }
  }

  saveSoon() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.save(), 400);
  }

  load() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) { this.#apply(JSON.parse(raw)); return; }
      const legacy = JSON.parse(localStorage.getItem(LEGACY_STORAGE_KEY) || 'null');   // first app version
      if (legacy && Array.isArray(legacy.pages)) {
        this.#apply({ pages: legacy.pages.map(p => p?.lines) });
        this.save();
        localStorage.removeItem(LEGACY_STORAGE_KEY);
      }
    } catch { /* corrupt or unavailable storage – start empty */ }
  }

  /** Validates stored data before using it. */
  #apply(data) {
    const isLines = a => Array.isArray(a) && a.every(s => typeof s === 'string');
    this.pages = (Array.isArray(data?.pages) ? data.pages : []).filter(isLines).filter(l => l.length).map(l => makePage([...l]));
    const e = data?.edit;
    this.edit = e && typeof e.text === 'string' && Array.isArray(e.marks) && e.marks.every(Number.isInteger)
      ? { text: e.text, marks: e.marks } : null;
    this.unchanged = 0;
  }
}
