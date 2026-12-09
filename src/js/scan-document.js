import { OCR, TEXT, STORAGE_KEY, LEGACY_STORAGE_KEY } from './config.js?v=0.7.0';
import { paragraphsOf } from './reflow.js?v=0.7.0';

/**
 * Matching key of a line: letters and digits of every script, lower-case, accents folded
 * ("Größe" → "große", "café" → "cafe"), so OCR accent errors don't create duplicates.
 */
export const normalize = s => s.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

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

const trigrams = key => {
  const set = new Set();
  for (let i = 0; i + 3 <= key.length; i++) set.add(key.slice(i, i + 3));
  return set;
};

/**
 * Index of every line already in the document (trigram inverted index → fuzzy lookup stays fast,
 * however long the book gets). Detects:
 *  - 'same'      the line is already there (OCR typos tolerated)
 *  - 'contained' the line is a fragment of a known line (e.g. cut off at the frame edge)
 *  - 'extends'   the line is a longer, complete version of a known fragment → upgrade it
 */
class LineIndex {
  constructor() { this.clear(); }

  clear() {
    this.entries = [];          // { key, grams:Set, page, line }
    this.postings = new Map();  // trigram → entry ids
  }

  add(key, page, line) {
    const id = this.entries.length;
    const grams = trigrams(key);
    this.entries.push({ key, grams, page, line });
    for (const g of grams) {
      let list = this.postings.get(g);
      if (!list) this.postings.set(g, (list = []));
      list.push(id);
    }
    return id;
  }

  replace(id, key) {
    const e = this.entries[id];
    const grams = trigrams(key);
    for (const g of grams) if (!e.grams.has(g)) {
      let list = this.postings.get(g);
      if (!list) this.postings.set(g, (list = []));
      list.push(id);
    }
    e.key = key; e.grams = grams;   // stale postings for removed trigrams are harmless (verified below)
  }

  /**
   * @param {string} key  normalised line
   * @param {(entry) => boolean} scope  which entries may match
   * @returns {{id: number, entry: object, kind: 'same'|'contained'|'extends'} | null}
   */
  find(key, scope) {
    const q = trigrams(key);
    if (!q.size) return null;
    const shared = new Map();
    for (const g of q) for (const id of this.postings.get(g) || []) shared.set(id, (shared.get(id) || 0) + 1);

    let best = null, bestScore = 0;
    for (const [id, n] of shared) {
      const e = this.entries[id];
      if (n < 0.5 * Math.min(q.size, e.grams.size) || !scope(e)) continue;
      let kind = null, score = 0;
      const s = similarity(key, e.key);
      if (s >= TEXT.similarity) { kind = 'same'; score = 1 + s; }
      else if (key.length >= TEXT.fragmentMinLen && e.key.length > key.length &&
               (e.key.includes(key) || n / q.size >= TEXT.containment)) { kind = 'contained'; score = n / q.size; }
      else if (e.key.length >= TEXT.fragmentMinLen && key.length >= e.key.length * 1.15 &&
               (key.includes(e.key) || n / e.grams.size >= TEXT.containment)) { kind = 'extends'; score = n / e.grams.size; }
      if (kind && score > bestScore) { best = { id, entry: e, kind }; bestScore = score; }
    }
    return best;
  }
}

/** A page: its lines and, per line, the best OCR confidence it was read with. */
const makePage = (lines = [], conf = []) => ({
  lines,
  conf: lines.map((_, i) => conf[i] ?? OCR.goodConfidence),
  order: lines.map(() => undefined),   // page position of each line (in-memory, from the page map)
  orderEpoch: null,                    // coordinate frame the positions belong to
});
const pageHeader = n => `— Page ${n} —`;
const HEADER_RE = /^— Page \d+ —$/gm;

/**
 * The scanned text: pages of de-duplicated lines, plus optional manual edits.
 *
 * Every line is checked against the whole document, so text is never added twice – also not
 * when you go back to an earlier page: lines from an old page are recognised, and only lines
 * that were missing there are filled in on that page.
 *
 * Manual edits are preserved: once the user edits the text, that text is kept as-is and lines
 * scanned afterwards are appended below it.
 */
export class ScanDocument {
  constructor() {
    this.pages = [];
    this.edit = null;          // { text, marks: number[] } – marks = line count per page at edit time
    this.unchanged = 0;
    this.index = new LineIndex();
  }

  get isEmpty() { return this.pages.length === 0 && !this.edit?.text; }

  #rebuildIndex() {
    this.index.clear();
    this.pages.forEach((p, pi) => p.lines.forEach((l, li) => this.index.add(normalize(l), pi, li)));
  }

  /** Short lines ("he said.") legitimately repeat in a book → only matched near the current page. */
  #lookup(key) {
    const last = this.pages.length - 1;
    const scope = key.length >= TEXT.globalMinLen ? () => true : e => e.page >= last - 1;
    return this.index.find(key, scope);
  }

  #confOf(match) {
    return this.pages[match.entry.page].conf[match.entry.line];
  }

  /**
   * Adds recognized lines and rates every line in view.
   *
   * Each stored line remembers the best confidence it was read with. A clearer re-read of a line
   * replaces a weak reading, so focusing on yellow parts turns them green.
   *
   * @param {import('./ocr.js').OcrLine[]} lines  all lines of one frame (valid, weak and cut-off)
   * @returns {{kind: 'empty'|'added'|'captured'|'same'|'revisit', added?: number, improved?: number,
   *            page?: number, states: ('good'|'unsure'|'cut')[]}}  states align with `lines`
   */
  ingest(lines) {
    const GOOD = OCR.goodConfidence;
    const items = lines.map(l => ({ ...l, key: normalize(l.text), match: null, state: 'cut' }));
    const valid = items.filter(it => it.valid);
    // Only compare with earlier frames: two equal lines within one frame are both really on the
    // page (books repeat lines), while OCR never invents a duplicate inside a single frame.
    for (const it of valid) it.match = this.#lookup(it.key);
    for (const it of items) {
      if (it.cut || it.valid) continue;
      const m = it.key.length >= 3 ? this.#lookup(it.key) : null;          // weak reading of a known line?
      it.state = m && this.#confOf(m) >= GOOD ? 'good' : 'unsure';
    }
    const states = () => items.map(it => it.state);

    if (valid.length < TEXT.minLinesPerFrame) {
      for (const it of valid) it.state = it.match && this.#confOf(it.match) >= GOOD ? 'good' : 'unsure';
      this.unchanged = 0;
      return { kind: 'empty', states: states() };
    }

    // 1. Which page does this view show?
    const votes = new Map();
    for (const it of valid) if (it.match) votes.set(it.match.entry.page, (votes.get(it.match.entry.page) || 0) + 1);
    const known = valid.filter(it => it.match).length;

    // 2. Target page: a new page, or the page this view mostly shows (can be an earlier one).
    let target;
    const newPage = !this.pages.length ||
      (known / valid.length < TEXT.newPageRatio && valid.length >= TEXT.newPageMinLines &&
       this.pages[this.pages.length - 1].lines.length >= 3);
    if (newPage) target = this.pages.length;
    else target = [...votes].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]?.[0] ?? this.pages.length - 1;

    // 3. Add unknown lines, upgrade weak readings and cut-off fragments.
    let added = 0, improved = 0;
    for (const it of valid) {
      const m = it.match;
      if (m) {
        const page = this.pages[m.entry.page], i = m.entry.line, stored = page.conf[i];
        const better = it.confidence >= OCR.keepConfidence &&
          (m.kind === 'extends' || (m.kind === 'same' && it.confidence >= stored + OCR.upgradeMargin));
        if (better) {
          if (page.lines[i] !== it.text) { page.lines[i] = it.text; this.index.replace(m.id, it.key); }
          page.conf[i] = m.kind === 'extends' ? it.confidence : Math.max(stored, it.confidence);
          improved++;
        }
        it.state = page.conf[i] >= GOOD ? 'good' : 'unsure';
        continue;
      }
      if (it.confidence < OCR.keepConfidence) { it.state = 'unsure'; continue; }
      if (target === this.pages.length) {
        const fresh = makePage();
        fresh.orderEpoch = it.orderEpoch ?? null;
        this.pages.push(fresh);
      }
      this.#insertLine(target, it);
      it.state = it.confidence >= GOOD ? 'good' : 'unsure';
      added++;
    }

    const revisit = target < this.pages.length - 1;
    if (added || improved) {
      this.unchanged = 0;
      this.save();
      return { kind: revisit ? 'revisit' : 'added', added, improved, page: target + 1, states: states() };
    }
    this.unchanged++;
    if (revisit) return { kind: 'revisit', added: 0, improved: 0, page: target + 1, states: states() };
    return { kind: this.unchanged === TEXT.stableRounds ? 'captured' : 'same', page: target + 1, states: states() };
  }

  /**
   * Puts a new line at its place on the page: a line read later (e.g. after focusing on a yellow
   * part) goes between its neighbours, not to the end. Falls back to appending when positions are
   * unknown (other session, lost track) or the text was edited by hand.
   */
  #insertLine(pageIdx, it) {
    const page = this.pages[pageIdx];
    let at = page.lines.length;
    const known = !this.edit && it.order != null && page.orderEpoch === it.orderEpoch &&
      page.order.every(o => o != null);
    if (known) {
      const i = page.order.findIndex(o => o > it.order);
      if (i >= 0) at = i;
    }
    if (at < page.lines.length) {
      for (const e of this.index.entries) if (e.page === pageIdx && e.line >= at) e.line++;
    }
    page.lines.splice(at, 0, it.text);
    page.conf.splice(at, 0, it.confidence);
    page.order.splice(at, 0, known ? it.order : undefined);
    this.index.add(it.key, pageIdx, at);
  }

  toText(join = false) {
    const fmt = lines => (join ? paragraphsOf(lines) : lines.join('\n'));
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
    const words = text.replace(HEADER_RE, '').split(/\s+/).filter(w => /\p{L}/u.test(w)).length;
    const unsure = this.pages.reduce((n, p) => n + p.conf.filter(c => c < OCR.goodConfidence).length, 0);
    return { pages: this.pages.length, words, unsure };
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
    this.index.clear();
    this.save();
    return snapshot;
  }

  restore(snapshot) {
    this.#apply(JSON.parse(snapshot));
    this.save();
  }

  // ---------- persistence ----------

  serialize() {
    return JSON.stringify({ v: 2, pages: this.pages.map(p => p.lines), conf: this.pages.map(p => p.conf), edit: this.edit });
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
    const confs = Array.isArray(data?.conf) ? data.conf : [];
    const confFor = i => (Array.isArray(confs[i]) ? confs[i].map(c => (Number.isFinite(c) ? c : undefined)) : []);
    this.pages = (Array.isArray(data?.pages) ? data.pages : [])
      .map((l, i) => [l, confFor(i)])
      .filter(([l]) => isLines(l) && l.length)
      .map(([l, c]) => makePage([...l], c));
    const e = data?.edit;
    this.edit = e && typeof e.text === 'string' && Array.isArray(e.marks) && e.marks.every(Number.isInteger)
      ? { text: e.text, marks: e.marks } : null;
    this.unchanged = 0;
    this.#rebuildIndex();
  }
}
