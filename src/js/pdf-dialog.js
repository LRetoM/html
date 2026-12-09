import { PDF_PREFS_KEY } from './config.js?v=0.7.0';
import { createBookPdf, pdfFileName, preloadPdf } from './pdf.js?v=0.7.0';
import { toast } from './ui.js?v=0.7.0';

const $ = id => document.getElementById(id);
const dialog = $('pdfDialog');
const form = $('pdfForm');
const nameInput = $('pdfName');
const authorInput = $('pdfAuthor');
const titlePageInput = $('pdfTitlePage');
const createBtn = $('pdfCreate');
const shareBtn = $('pdfShare');

let getText = () => '';
let busy = false;

const canShareFiles = (() => {
  try {
    return typeof navigator.canShare === 'function' &&
      navigator.canShare({ files: [new File(['x'], 'x.pdf', { type: 'application/pdf' })] });
  } catch { return false; }
})();

function loadPrefs() {
  try { return JSON.parse(localStorage.getItem(PDF_PREFS_KEY) || '{}') || {}; } catch { return {}; }
}
function savePrefs(p) {
  try { localStorage.setItem(PDF_PREFS_KEY, JSON.stringify(p)); } catch { /* ignore */ }
}

function readForm() {
  return {
    title: nameInput.value.trim() || 'Book scan',
    author: authorInput.value.trim(),
    format: form.elements.pdfFormat.value || 'a5',
    titlePage: titlePageInput.checked,
  };
}

function setBusy(on, label) {
  busy = on;
  createBtn.disabled = shareBtn.disabled = on;
  createBtn.textContent = on ? label : 'Download PDF';
}

async function build() {
  const opts = readForm();
  savePrefs(opts);
  const { blob, missing } = await createBookPdf({ ...opts, text: getText() });
  return { blob, missing, name: pdfFileName(opts.title), title: opts.title };
}

function download({ blob, name }) {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

const sharePdf = pdf =>
  navigator.share({ files: [new File([pdf.blob], pdf.name, { type: 'application/pdf' })], title: pdf.title });

async function run(action) {
  if (busy) return;
  setBusy(true, 'Creating…');
  let pdf = null;
  try {
    pdf = await build();
    if (action === 'share') await sharePdf(pdf);
    else download(pdf);
    dialog.close();
    if (pdf.missing.length) {
      const sample = pdf.missing.slice(0, 8).join(' ');
      toast(`PDF created – ${pdf.missing.length} character${pdf.missing.length > 1 ? 's' : ''} can't be shown by the book font: ${sample}`, { ms: 7000 });
    } else {
      toast(action === 'share' ? 'PDF shared' : `Saved “${pdf.name}”`);
    }
  } catch (e) {
    if (e?.name === 'AbortError') { /* user closed the share sheet */ }
    else if (pdf && e?.name === 'NotAllowedError') {
      // Safari only allows sharing right after a tap; building a long book can take longer.
      dialog.close();
      toast('Your PDF is ready', { action: 'Share', onAction: () => sharePdf(pdf).catch(() => {}) });
    } else {
      toast(e?.message || 'The PDF could not be created');
    }
  } finally {
    setBusy(false);
  }
}

/** @param {() => string} textSource  returns the text to typeset */
export function initPdfDialog(textSource) {
  getText = textSource;
  shareBtn.hidden = !canShareFiles;

  form.addEventListener('submit', e => { e.preventDefault(); run('download'); });
  shareBtn.addEventListener('click', () => run('share'));
  $('pdfClose').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', e => { if (e.target === dialog && !busy) dialog.close(); });   // tap outside
  dialog.addEventListener('cancel', e => { if (busy) e.preventDefault(); });
}

export function openPdfDialog() {
  const p = loadPrefs();
  nameInput.value = p.title || '';
  authorInput.value = p.author || '';
  const fmt = form.querySelector(`input[name="pdfFormat"][value="${p.format}"]`);
  if (fmt) fmt.checked = true;
  titlePageInput.checked = p.titlePage !== false;
  dialog.showModal();
  if (!nameInput.value) nameInput.focus();
  preloadPdf(getText()).catch(() => {});   // fetch library + font while the user types
}
