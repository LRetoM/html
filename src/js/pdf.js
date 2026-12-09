import { PDF } from './config.js?v=0.5.1';
import { splitPages, toBlocks } from './reflow.js?v=0.5.1';

/*
 * Book-style PDF export.
 *
 * jsPDF and the fonts are loaded on first use only (then cached by the browser); all pinned and
 * integrity-checked. Crimson Text is used when it covers every character of the book; otherwise
 * Gentium Book Plus (Latin incl. Vietnamese, Greek, Cyrillic). jsPDF subsets the font, so PDFs
 * stay small.
 *
 * Layout: title page (+ blank verso), mirrored margins, justified paragraphs with first-line
 * indent, chapters on a new page, running heads, folios, orphan/widow control.
 */

const FORMATS = {
  a5:     { size: 11,   lead: 1.42, top: 60, bottom: 66, inner: 58, outer: 46, title: 26 },
  a4:     { size: 12,   lead: 1.45, top: 84, bottom: 88, inner: 84, outer: 66, title: 32 },
  letter: { size: 12,   lead: 1.45, top: 80, bottom: 84, inner: 80, outer: 64, title: 32 },
};
const INK = [28, 26, 24];
const MUTED = [120, 116, 110];
const FAMILY = 'Crimson';

let libLoading = null;
const familyLoading = {};      // family → Promise<{normal, italic, bold}> (base64 TTF)

function loadScript({ src, integrity }) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.integrity = integrity;
    s.crossOrigin = 'anonymous';
    s.onload = resolve;
    s.onerror = () => { s.remove(); reject(new Error('The PDF library could not be loaded.')); };
    document.head.append(s);
  });
}

async function fetchFont({ url, integrity }) {
  const res = await fetch(url, { integrity, mode: 'cors', credentials: 'omit' });
  if (!res.ok) throw new Error('The book font could not be loaded.');
  const bytes = new Uint8Array(await res.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function loadLib() {
  if (!libLoading) {
    libLoading = (window.jspdf ? Promise.resolve() : loadScript(PDF.script))
      .then(() => window.jspdf.jsPDF)
      .catch(e => { libLoading = null; throw e; });
  }
  return libLoading;
}

function loadFamily(name) {
  if (!familyLoading[name]) {
    familyLoading[name] = Promise.all(
      Object.entries(PDF.families[name]).map(async ([style, f]) => [style, await fetchFont(f)]),
    ).then(Object.fromEntries).catch(e => { delete familyLoading[name]; throw e; });
  }
  return familyLoading[name];
}

/** Characters Crimson Text certainly has (Latin incl. most accents, common punctuation). */
const CRIMSON_SAFE_RE = /^[\u0000-ſ‐-‧‰-›€]*$/u;

/** Starts loading the PDF engine in the background (e.g. when the dialog opens). */
export function preloadPdf(text = '') {
  const jobs = [loadLib(), loadFamily('crimson')];
  if (!CRIMSON_SAFE_RE.test(text)) jobs.push(loadFamily('gentium'));   // Greek, Cyrillic, ẞ, Vietnamese …
  return Promise.all(jobs);
}

/** Safe file name from a title. */
export function pdfFileName(title) {
  const base = title.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return (base || 'Book scan') + '.pdf';
}

/**
 * @param {{text: string, title: string, author?: string, format?: 'a5'|'a4'|'letter', titlePage?: boolean}} opts
 * @returns {Promise<{blob: Blob, missing: string[]}>}  missing = characters no font can show
 */
export async function createBookPdf({ text, title, author = '', format = 'a5', titlePage = true }) {
  const nfc = s => s.normalize('NFC');
  const blocks = toBlocks(splitPages(nfc(text)));
  if (!blocks.length) throw new Error('There is no text to put into the PDF yet.');
  title = nfc(title); author = nfc(author);

  const used = new Set();
  const collect = s => { for (const ch of s) if (!/\s/u.test(ch)) used.add(ch); };
  blocks.forEach(b => collect(b.text));
  collect(title + author + 'Scanned with Book Scanner ·…0123456789' + new Date().toLocaleDateString());

  const JsPDF = await loadLib();
  const opts = { title, author, format };
  // Crimson Text if it has every character, otherwise Gentium Book Plus (wide script coverage).
  let book = new BookWriter(JsPDF, opts, await loadFamily('crimson'));
  let missing = book.missing(used);
  if (missing.length) {
    const alt = new BookWriter(JsPDF, opts, await loadFamily('gentium'));
    const altMissing = alt.missing(used);
    if (altMissing.length < missing.length) { book = alt; missing = altMissing; }
  }
  if (titlePage) book.titlePage();
  await book.body(blocks);
  book.finish();
  return { blob: book.doc.output('blob'), missing };
}

class BookWriter {
  constructor(JsPDF, { title, author, format }, fonts) {
    this.L = FORMATS[format] || FORMATS.a5;
    this.title = title.trim() || 'Untitled';
    this.author = author.trim();
    const d = this.doc = new JsPDF({ unit: 'pt', format, compress: true });
    for (const style of ['normal', 'italic', 'bold']) {
      const file = `${FAMILY}-${style}.ttf`;
      d.addFileToVFS(file, fonts[style]);
      d.addFont(file, FAMILY, style);
    }
    this.codeMap = d.internal.getFont(FAMILY, 'normal')?.metadata?.cmap?.unicode?.codeMap || null;
    d.setProperties({ title: this.title, author: this.author, subject: 'Scanned book', creator: 'Book Scanner' });
    this.W = d.internal.pageSize.getWidth();
    this.H = d.internal.pageSize.getHeight();
    this.measure = this.W - this.L.inner - this.L.outer;
    this.lh = this.L.size * this.L.lead;
    this.limit = this.H - this.L.bottom;       // lowest baseline
    this.pages = [];                           // per physical page: { folio, head }
    this.used = false;
    this.chapter = '';
    this.widths = new Map();
  }

  /** Characters of `chars` the embedded font has no glyph for. */
  missing(chars) {
    if (!this.codeMap) return [];
    return [...chars].filter(ch => !this.codeMap[ch.codePointAt(0)]);
  }

  // ---------- primitives ----------

  font(style, size, color = INK) {
    this.doc.setFont(FAMILY, style);
    this.doc.setFontSize(size);
    this.doc.setTextColor(...color);
    this.fontKey = style + size;
  }

  width(s) {
    const k = this.fontKey + '|' + s;
    let w = this.widths.get(k);
    if (w === undefined) { w = this.doc.getTextWidth(s); this.widths.set(k, w); }
    return w;
  }

  newPage({ folio = true, head = true } = {}) {
    if (this.used) this.doc.addPage();
    this.used = true;
    this.n = this.doc.getNumberOfPages();
    this.pages[this.n] = { folio, head: head ? this.headFor(this.n) : null };
    this.recto = this.n % 2 === 1;
    this.x = this.recto ? this.L.inner : this.L.outer;
    this.y = this.L.top + this.L.size;         // first baseline
  }

  headFor(n) {
    return n % 2 === 0 ? (this.author || this.title) : (this.chapter || this.title);
  }

  /** Greedy line breaking with optional first-line indent. */
  breakLines(text, width, indent = 0) {
    const space = this.width(' ');
    const lines = [];
    let words = [], w = 0, avail = width - indent;
    const push = () => { lines.push({ words, w, avail }); words = []; w = 0; avail = width; };
    for (let word of text.split(/\s+/).filter(Boolean)) {
      let ww = this.width(word);
      while (ww > width) {                                   // a single word wider than the line
        if (words.length) push();
        let cut = word.length - 1;
        while (cut > 1 && this.width(word.slice(0, cut)) > avail) cut--;
        words.push(word.slice(0, cut)); w = this.width(word.slice(0, cut)); push();
        word = word.slice(cut); ww = this.width(word);
      }
      if (words.length && w + space + ww > avail) push();
      w += (words.length ? space : 0) + ww;
      words.push(word);
    }
    if (words.length) push();
    return lines;
  }

  drawLine(line, x, justify) {
    const space = this.width(' ');
    const gaps = line.words.length - 1;
    const extra = gaps ? (line.avail - line.w) / gaps : 0;
    if (!justify || !gaps || extra > space * 2.2) {          // last line, or a gap too wide to look good
      this.doc.text(line.words.join(' '), x, this.y);
      return;
    }
    let cx = x;
    for (const word of line.words) {
      this.doc.text(word, cx, this.y);
      cx += this.width(word) + space + extra;
    }
  }

  centered(text, style, size, color = INK) {
    this.font(style, size, color);
    for (const line of this.breakLines(text, this.measure)) {
      this.doc.text(line.words.join(' '), this.x + (this.measure - line.w) / 2, this.y);
      this.y += size * 1.25;
    }
  }

  linesLeft() {
    return this.y <= this.limit ? Math.floor((this.limit - this.y) / this.lh) + 1 : 0;
  }

  // ---------- content ----------

  titlePage() {
    this.newPage({ folio: false, head: false });
    this.y = this.H * 0.34;
    this.centered(this.title, 'bold', this.L.title);
    this.y += this.L.size * 1.2;
    const cx = this.x + this.measure / 2;
    this.doc.setDrawColor(...MUTED);
    this.doc.setLineWidth(0.6);
    this.doc.line(cx - 28, this.y - this.L.size, cx + 28, this.y - this.L.size);
    this.y += this.L.size * 0.6;
    if (this.author) this.centered(this.author, 'italic', this.L.size * 1.35);
    this.y = this.H - this.L.bottom;
    const date = new Date().toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
    this.centered(`Scanned with Book Scanner · ${date}`, 'italic', this.L.size * 0.8, MUTED);
    this.newPage({ folio: false, head: false });             // blank verso: the text starts on a right-hand page
  }

  async body(blocks) {
    this.newPage({ head: false });
    let indent = false;                                      // no indent after a heading / at the start
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (b.type === 'chapter') { this.chapterHeading(b.text); indent = false; }
      else if (b.type === 'subtitle') { this.chapterSubtitle(b.text); indent = false; }
      else if (b.type === 'heading') { this.subHeading(b.text); indent = false; }
      else { this.paragraph(b.text, indent); indent = true; }
      if (i % 40 === 39) await new Promise(r => setTimeout(r));   // keep the UI responsive on long books
    }
  }

  chapterHeading(text) {
    const atTop = this.y <= this.L.top + this.L.size + 0.5;
    if (!atTop) this.newPage({ head: false });
    else this.pages[this.n].head = null;                     // no running head on a chapter opening
    this.chapter = text;
    this.y = this.L.top + this.H * 0.12;
    this.centered(text, 'bold', this.L.size * 1.6);
    this.y += this.lh * 1.6;
  }

  chapterSubtitle(text) {
    this.y -= this.lh * 1.1;
    this.centered(text, 'italic', this.L.size * 1.2);
    this.y += this.lh * 1.4;
  }

  subHeading(text) {
    if (this.linesLeft() < 5) this.newPage();
    else if (this.y > this.L.top + this.L.size + 0.5) this.y += this.lh * 0.8;
    this.centered(text, 'bold', this.L.size * 1.05);
    this.y += this.lh * 0.6;
  }

  paragraph(text, indent) {
    this.font('normal', this.L.size);
    const lines = this.breakLines(text, this.measure, indent ? this.L.size * 1.4 : 0);
    let i = 0;
    while (i < lines.length) {
      const left = this.linesLeft();
      const remaining = lines.length - i;
      let take = Math.min(left, remaining);
      if (take < remaining) {
        if (i === 0 && take === 1) take = 0;                  // orphan: never a lone first line at the bottom
        else if (remaining - take === 1 && take > 1) take--;  // widow: never a lone last line on the next page
      }
      for (let k = 0; k < take; k++, i++) {
        const line = lines[i];
        const x = this.x + (line.avail < this.measure ? this.measure - line.avail : 0);
        this.drawLine(line, x, i < lines.length - 1);
        this.y += this.lh;
      }
      if (i < lines.length) { this.newPage(); this.font('normal', this.L.size); }
    }
  }

  /** Running heads and folios, drawn last so every page knows its context. */
  finish() {
    const total = this.doc.getNumberOfPages();
    for (let n = 1; n <= total; n++) {
      const p = this.pages[n];
      if (!p) continue;
      this.doc.setPage(n);
      const x = n % 2 === 1 ? this.L.inner : this.L.outer;
      const cx = x + this.measure / 2;
      if (p.head) {
        this.font('italic', this.L.size * 0.8, MUTED);
        let head = p.head;
        while (head.length > 4 && this.width(head) > this.measure) head = head.slice(0, -2).trimEnd() + '…';
        this.doc.text(head, cx, this.L.top - this.L.size * 1.6, { align: 'center' });
      }
      if (p.folio) {
        this.font('normal', this.L.size * 0.85, MUTED);
        this.doc.text(String(n), cx, this.H - this.L.bottom + this.L.size * 2.6, { align: 'center' });
      }
    }
  }
}
