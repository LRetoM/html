/** All DOM access lives here – the rest of the app talks to these functions. */

const $ = id => document.getElementById(id);

export const el = {
  stage: $('stage'),
  video: $('video'),
  view: $('view'),
  status: $('status'),
  statusText: $('statusText'),
  progress: $('progress'),
  guide: $('guide'),
  edgeHint: $('edgeHint'),
  doneMark: $('doneMark'),
  torch: $('torch'),
  debug: $('debug'),
  toggle: $('toggle'),
  toggleLabel: $('toggleLabel'),
  pause: $('pause'),
  pauseLabel: $('pauseLabel'),
  pausedBadge: $('pausedBadge'),
  version: $('version'),
  langLabel: $('langLabel'),
  out: $('out'),
  join: $('join'),
  stats: $('stats'),
  editHint: $('editHint'),
  unsureHint: $('unsureHint'),
  copy: $('copy'),
  save: $('save'),
  pdf: $('pdf'),
  share: $('share'),
  clear: $('clear'),
  toast: $('toast'),
  toastText: $('toastText'),
  toastAction: $('toastAction'),
};

/**
 * Free status message (errors, start-up).
 * @param {'idle'|'info'|'busy'|'reading'|'done'|'warn'|'error'} tone
 * @param {string} [icon] one of the icons in the status pill
 */
export function setStatus(text, tone = 'idle', icon = 'none') {
  el.statusText.textContent = text;
  el.status.dataset.tone = tone;
  el.status.dataset.icon = icon;
  setProgress(null);
}

/**
 * Scanning states – icon first, as few words as possible.
 * @param {'look'|'reading'|'hold'|'closer'|'down'|'up'|'onepage'|'done'|'paused'} state
 * @param {{good?: number, total?: number}} [p]
 */
export function setState(state, p = {}) {
  const count = p.total ? `${p.good}/${p.total}` : '';
  const S = {
    look:    ['Looking', 'info', 'look'],
    reading: [count || 'Reading', 'reading', 'read'],
    hold:    [count ? `Hold · ${count}` : 'Hold', 'warn', 'hold'],
    closer:  ['Closer', 'warn', 'closer'],
    down:    ['Move down', 'warn', 'down'],
    up:      ['Move up', 'warn', 'up'],
    onepage: ['One page', 'warn', 'onepage'],
    done:    [count ? `Done · ${p.total}` : 'Done', 'done', 'done'],
    paused:  ['Paused', 'idle', 'paused'],
  }[state];
  if (S) setStatus(S[0], S[1], S[2]);
  setEdgeHint(state === 'down' ? 'down' : state === 'up' ? 'up' : null);
}

/** @param {number|null} p 0…1, or null to hide */
export function setProgress(p) {
  el.progress.hidden = p == null;
  if (p != null) el.progress.style.setProperty('--p', String(Math.max(0, Math.min(1, p))));
}

/** Pulsing arrow at the image edge: "move the camera this way". */
export function setEdgeHint(dir) {
  el.edgeHint.hidden = !dir;
  el.edgeHint.classList.toggle('up', dir === 'up');
}

let doneTimer = 0;
/** Big ✓ for a moment when a page is complete. */
export function flashDone() {
  clearTimeout(doneTimer);
  el.doneMark.hidden = false;
  el.doneMark.classList.remove('show');
  requestAnimationFrame(() => el.doneMark.classList.add('show'));
  doneTimer = setTimeout(() => { el.doneMark.hidden = true; }, 1400);
}

export function setRunning(on) {
  el.toggle.classList.toggle('on', on);
  el.toggle.setAttribute('aria-pressed', String(on));
  el.toggle.setAttribute('aria-label', on ? 'Stop scanning' : 'Start scanning');
  el.toggleLabel.textContent = on ? 'Stop' : 'Start scanning';
  el.pause.disabled = !on;
  if (!on) setPaused(false);
}

export function setPaused(on) {
  el.pause.classList.toggle('on', on);
  el.pause.setAttribute('aria-pressed', String(on));
  el.pause.setAttribute('aria-label', on ? 'Continue reading' : 'Pause reading');
  el.pauseLabel.textContent = on ? 'Continue' : 'Pause';
  el.pausedBadge.hidden = !on;
  el.stage.classList.toggle('paused', on);
  if (on) setEdgeHint(null);
}

export function setVersion(v) {
  el.version.textContent = 'v' + v;
}

export function setBusy(busy) {
  el.toggle.disabled = busy;
  el.toggle.classList.toggle('busy', busy);
}

/** Camera is on, OCR engine still loading – the main button cancels. */
export function setStarting(on) {
  el.toggle.classList.toggle('busy', on);
  el.toggle.setAttribute('aria-label', on ? 'Cancel start' : 'Start scanning');
  el.toggleLabel.textContent = on ? 'Cancel' : 'Start scanning';
}

export function setLive(on) {
  el.stage.classList.toggle('live', on);
  // the pause button is visible as soon as the camera is on; it is enabled by setRunning(true)
  el.pause.hidden = el.pauseLabel.hidden = !on;
  if (!on) {
    setEdgeHint(null);
    el.guide.classList.remove('steady', 'reading');
    setTorch({ available: false, on: false });
  }
}

export function setReading(on) {
  el.guide.classList.toggle('reading', on);
}

/** Corner brackets turn green while the image is good enough to read. */
export function showFrameQuality(s) {
  el.guide.classList.toggle('steady', s.steady && s.quality >= 0.7);
}

/** Matches the preview to the camera's aspect ratio. */
export function setAspect(w, h) {
  if (w && h) el.stage.style.setProperty('--ar', (w / h).toFixed(4));
}

export function setTorch({ available, on }) {
  el.torch.hidden = !available;
  el.torch.setAttribute('aria-pressed', String(!!on));
}

/**
 * @param {string} text
 * @param {{pages: number, words: number, unsure?: number}} stats
 * @param {boolean} edited
 */
export function showText(text, { pages, words, unsure = 0 }, edited) {
  if (el.out.value !== text) el.out.value = text;
  el.stats.textContent = `${pages} ${pages === 1 ? 'page' : 'pages'} · ${words.toLocaleString()} ${words === 1 ? 'word' : 'words'}`;
  el.editHint.hidden = !edited;
  el.unsureHint.hidden = !unsure;
  el.unsureHint.textContent = unsure ? `⚠ ${unsure} ${unsure === 1 ? 'line was' : 'lines were'} hard to read – please check` : '';
  const empty = !text.trim();
  for (const b of [el.copy, el.save, el.pdf, el.share, el.clear]) b.disabled = empty;
}

let toastTimer = 0;
/** Small non-blocking message, optionally with one action (e.g. Undo). */
export function toast(message, { action, onAction, ms = 2600 } = {}) {
  clearTimeout(toastTimer);
  el.toastText.textContent = message;
  el.toastAction.hidden = !action;
  el.toastAction.textContent = action || '';
  el.toastAction.onclick = action ? () => { hideToast(); onAction?.(); } : null;
  el.toast.hidden = false;
  requestAnimationFrame(() => el.toast.classList.add('show'));
  toastTimer = setTimeout(hideToast, action ? Math.max(ms, 5000) : ms);
}

function hideToast() {
  clearTimeout(toastTimer);
  el.toast.classList.remove('show');
  toastTimer = setTimeout(() => { el.toast.hidden = true; }, 250);
}

export function showDebug(on) { el.debug.hidden = !on; }
export function setDebug(text) { el.debug.textContent = text; }

export function haptic(ms = 25) {
  try { navigator.vibrate?.(ms); } catch { /* unsupported */ }
}
