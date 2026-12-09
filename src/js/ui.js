/** All DOM access lives here – the rest of the app talks to these functions. */

const $ = id => document.getElementById(id);

export const el = {
  stage: $('stage'),
  video: $('video'),
  status: $('status'),
  statusText: $('statusText'),
  progress: $('progress'),
  guide: $('guide'),
  meterFill: $('meterFill'),
  torch: $('torch'),
  debug: $('debug'),
  toggle: $('toggle'),
  toggleLabel: $('toggleLabel'),
  pause: $('pause'),
  pauseLabel: $('pauseLabel'),
  pausedBadge: $('pausedBadge'),
  view: $('view'),
  readout: $('readout'),
  readGood: $('readGood'),
  readUnsure: $('readUnsure'),
  readoutText: $('readoutText'),
  legend: $('legend'),
  version: $('version'),
  langLabel: $('langLabel'),
  out: $('out'),
  join: $('join'),
  stats: $('stats'),
  editHint: $('editHint'),
  copy: $('copy'),
  save: $('save'),
  pdf: $('pdf'),
  share: $('share'),
  clear: $('clear'),
  toast: $('toast'),
  toastText: $('toastText'),
  toastAction: $('toastAction'),
};

/** @param {'idle'|'info'|'busy'|'reading'|'done'|'warn'|'error'} tone */
export function setStatus(text, tone = 'idle') {
  el.statusText.textContent = text;
  el.status.dataset.tone = tone;
  setProgress(null);
}

/** @param {number|null} p 0…1, or null to hide */
export function setProgress(p) {
  el.progress.hidden = p == null;
  if (p != null) el.progress.style.setProperty('--p', String(Math.max(0, Math.min(1, p))));
}

export function setRunning(on) {
  el.toggle.classList.toggle('on', on);
  el.toggle.setAttribute('aria-pressed', String(on));
  el.toggle.setAttribute('aria-label', on ? 'Stop scanning' : 'Start scanning');
  el.toggleLabel.textContent = on ? 'Stop' : 'Start scanning';
  el.pause.disabled = !on;
  if (on) showReadout('waiting');
  else setPaused(false);
}

export function setPaused(on) {
  el.pause.classList.toggle('on', on);
  el.pause.setAttribute('aria-pressed', String(on));
  el.pause.setAttribute('aria-label', on ? 'Continue reading' : 'Pause reading');
  el.pauseLabel.textContent = on ? 'Continue' : 'Pause';
  el.pausedBadge.hidden = !on;
  el.stage.classList.toggle('paused', on);
  if (on) showReadout(null);
  else if (el.stage.classList.contains('live') && !el.pause.disabled) showReadout('waiting');   // resumed
}

/**
 * Reading progress of the current view.
 * @param {{good:number, unsure:number} | 'waiting' | 'loading' | null} p
 */
export function showReadout(p) {
  el.readout.hidden = p == null;
  if (p == null) return;
  if (typeof p === 'string') {
    el.readGood.style.width = el.readUnsure.style.width = '0%';
    el.readout.classList.remove('complete');
    el.readoutText.textContent = p === 'loading' ? 'Loading text recognition…' : 'Looking for text…';
    return;
  }
  const total = p.good + p.unsure;
  const complete = total > 0 && p.unsure === 0 && !p.cutOff;  // p: page-map progress
  el.readGood.style.width = total ? (p.good / total * 100).toFixed(1) + '%' : '0%';
  el.readUnsure.style.width = total ? (p.unsure / total * 100).toFixed(1) + '%' : '0%';
  el.readout.classList.toggle('complete', complete);
  el.readoutText.textContent = !total ? 'No text in view'
    : complete ? `✓ All ${total} lines read`
    : p.unsure === 0 ? `${total} of ${total} in view · page cut off`
    : `${p.good} of ${total} lines read`;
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
  // scanning controls are visible as soon as the camera is on; pause is enabled by setRunning(true)
  el.pause.hidden = el.pauseLabel.hidden = el.legend.hidden = !on;
  if (!on) {
    showReadout(null);
    el.meterFill.style.width = '0%';
    el.guide.classList.remove('steady', 'reading');
    setTorch({ available: false, on: false });
  }
}

export function setReading(on) {
  el.guide.classList.toggle('reading', on);
}

/** Meter = quality of the best recent frame for reading (sharpness × slow enough motion). */
export function showStability(s) {
  const q = s.steady ? s.quality : 0;
  el.meterFill.style.width = Math.round(q * 100) + '%';
  el.meterFill.classList.toggle('ok', q >= 0.7);
  el.guide.classList.toggle('steady', s.steady && q >= 0.7);
}

/** Matches the preview to the camera's aspect ratio, so what you see is exactly what OCR reads. */
export function setAspect(w, h) {
  if (w && h) el.stage.style.setProperty('--ar', (w / h).toFixed(4));
}

export function setTorch({ available, on }) {
  el.torch.hidden = !available;
  el.torch.setAttribute('aria-pressed', String(!!on));
}

export function showText(text, { pages, words }, edited) {
  if (el.out.value !== text) el.out.value = text;
  el.stats.textContent = `${pages} ${pages === 1 ? 'page' : 'pages'} · ${words.toLocaleString()} ${words === 1 ? 'word' : 'words'}`;
  el.editHint.hidden = !edited;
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
