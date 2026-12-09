/**
 * Turns scanned lines back into book structure: paragraphs and headings.
 *
 * OCR delivers physical lines. A paragraph ends where a line is clearly shorter than a full
 * line and ends with closing punctuation; hyphenated line breaks are re-joined; page furniture
 * (page numbers, running heads) is dropped.
 */

export const PAGE_HEADER_RE = /^— Page \d+ —$/;

/** Chapter openings in the supported languages. */
const CHAPTER_RE = new RegExp('^(?:' + [
  'chapter', 'part', 'book', 'prologue', 'epilogue', 'introduction', 'preface', 'afterword', 'foreword', 'appendix',
  'kapitel', 'teil', 'buch', 'prolog', 'epilog', 'vorwort', 'nachwort', 'einleitung', 'anhang',
  'chapitre', 'partie', 'livre', 'préface', 'épilogue', 'capítulo', 'parte', 'libro', 'capitolo', 'prólogo', 'epílogo',
  'hoofdstuk', 'deel', 'rozdział', 'część', 'kapitola', 'část', 'fejezet', 'rész', 'capitolul', 'bölüm',
  'luku', 'osa', 'nodaļa', 'skyrius', 'peatükk', 'глава', 'часть', 'розділ', 'частина', 'пролог', 'эпилог',
  'κεφάλαιο', 'μέρος', 'πρόλογος', 'chương', 'phần',
].join('|') + ')(?![\\p{L}])', 'iu');
const ENDS_SENTENCE_RE = /[.!?:;…"”’»«›‹)\]。！？]$/u;
/** A line-end hyphen after these is a real compound hyphen, not a word split. */
const KEEP_HYPHEN_RE = /(?:^|[\s“"'‘„«(])(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|self|well|ill|half|all|ex|non|anti|semi|post|pre|great|vice|half|cross|long|short|high|low|so|by)-$/i;
const LONG_LINE = 160;         // longer than any OCR line → it is already a paragraph (edited / joined text)

/** Splits plain text (as shown in the text box) into pages of lines. Blank lines are kept as ''. */
export function splitPages(text) {
  const pages = [[]];
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim();
    if (PAGE_HEADER_RE.test(line)) { if (pages[pages.length - 1].length) pages.push([]); continue; }
    pages[pages.length - 1].push(line);
  }
  // Blank lines around a page marker only separate scanned pages – they are not paragraph breaks.
  return pages
    .map(p => { let a = 0, b = p.length; while (a < b && !p[a]) a++; while (b > a && !p[b - 1]) b--; return p.slice(a, b); })
    .filter(p => p.length);
}

const lettersOf = s => (s.match(/\p{L}/gu) || []).length;
const hasLower = s => /\p{Ll}/u.test(s);

const isPageNumber = (line, atEdge) => /^\d{1,4}$/.test(line) || (atEdge && /^[ivxlc]{1,6}$/.test(line)); // "23", "xiv"

/** Running head with page number – only considered at the top/bottom of a scanned page. */
const isRunningHead = line => line.length <= 60 && !hasLower(line) &&
  (/^\d{1,4}\s+\S/.test(line) || /\S\s+\d{1,4}$/.test(line));                               // "24 A TALE OF TWO CITIES"

/** Chapter subtitle directly after "CHAPTER I": short, no sentence punctuation. */
const isSubtitle = line => line.length <= 60 && line.split(/\s+/).length <= 8 && !/[.,;:!?]$/.test(line);

/** @returns {'chapter'|'heading'|null} */
function headingKind(line) {
  if (line.length > 60) return null;
  const words = line.split(/\s+/).length;
  if (CHAPTER_RE.test(line) && words <= 8 && !/[,;]$/.test(line)) return 'chapter';
  if (lettersOf(line) >= 4 && !hasLower(line) && words <= 8) return 'heading';
  return null;
}

function typicalLength(lines) {
  const lens = lines.filter(Boolean).map(l => l.length).sort((a, b) => a - b);
  if (lens.length < 3) return 0;
  return lens[Math.floor(lens.length * 0.8)];
}

/**
 * @param {string[][]} pages  pages of lines
 * @param {{acrossPages?: boolean}} [opts]  continue an open paragraph onto the next page
 * @returns {{type: 'chapter'|'subtitle'|'heading'|'para', text: string}[]}
 */
export function toBlocks(pages, { acrossPages = true } = {}) {
  const blocks = [];
  const allTypical = typicalLength(pages.flat());
  let buf = '';
  const flush = () => { if (buf) blocks.push({ type: 'para', text: buf }); buf = ''; };

  pages.forEach((lines, pi) => {
    if (!acrossPages && pi > 0) flush();
    const typical = typicalLength(lines) || allTypical;
    const content = lines.map((l, i) => i).filter(i => lines[i]);
    const edge = new Set([...content.slice(0, 2), ...content.slice(-2)]);

    lines.forEach((line, i) => {
      if (!line) { flush(); return; }
      // "KAPITEL 2" looks like a running head ("24 A TALE …") – a chapter heading always wins
      if (isPageNumber(line, edge.has(i)) || (edge.has(i) && isRunningHead(line) && !CHAPTER_RE.test(line))) return;

      const last = blocks[blocks.length - 1];
      if (!buf && last?.type === 'chapter' && isSubtitle(line)) { blocks.push({ type: 'subtitle', text: line }); return; }

      const kind = !buf || ENDS_SENTENCE_RE.test(buf) ? headingKind(line) : null;
      if (kind) { flush(); blocks.push({ type: kind, text: line }); return; }

      if (!buf) buf = line;
      else if (/\p{L}-$/u.test(buf) && /^\p{Ll}/u.test(line)) {
        buf = KEEP_HYPHEN_RE.test(buf) ? buf + line : buf.slice(0, -1) + line;              // "seventy-five" vs "de-spair"
      }
      else buf += ' ' + line;

      const short = typical && line.length < typical * 0.72;
      if (line.length > LONG_LINE || (short && ENDS_SENTENCE_RE.test(line))) flush();
    });
  });
  flush();
  return blocks;
}

/** Paragraph view of a single scanned page (for the "Paragraphs" switch). */
export function paragraphsOf(lines) {
  return toBlocks([lines], { acrossPages: false }).map(b => b.text).join('\n\n');
}
