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
  marks: $('marks'),
  readout: $('readout'),
  readGood: $('readGood'),
  readUnsure: $('readUnsure'),
  readoutText: $('readoutText'),
  legend: $('legend'),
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
  el.pause.hidden = el.pauseLabel.hidden = el.legend.hidden = !on;
  if (!on) { setPaused(false); showReadout(null); }
}

export function setPaused(on) {
  el.pause.classList.toggle('on', on);
  el.pause.setAttribute('aria-pressed', String(on));
  el.pause.setAttribute('aria-label', on ? 'Continue reading' : 'Pause reading');
  el.pauseLabel.textContent = on ? 'Continue' : 'Pause';
  el.pausedBadge.hidden = !on;
  el.stage.classList.toggle('paused', on);
  if (on) showReadout(null);
}

/** Reading progress of the current view. @param {{good:number, unsure:number}|null} p */
export function showReadout(p) {
  const total = p ? p.good + p.unsure : 0;
  el.readout.hidden = !total;
  if (!total) return;
  el.readGood.style.width = (p.good / total * 100).toFixed(1) + '%';
  el.readUnsure.style.width = (p.unsure / total * 100).toFixed(1) + '%';
  el.readout.classList.toggle('complete', p.unsure === 0);
  el.readoutText.textContent = p.unsure === 0 ? `All ${total} lines read` : `${p.good} of ${total} lines read`;
}

export function setBusy(busy) {
  el.toggle.disabled = busy;
  el.toggle.classList.toggle('busy', busy);
}

export function setLive(on) {
  el.stage.classList.toggle('live', on);
  if (!on) {
    el.meterFill.style.width = '0%';
    el.guide.classList.remove('steady', 'reading');
    setTorch({ available: false, on: false });
  }
}

export function setReading(on) {
  el.guide.classList.toggle('reading', on);
}

export function showStability(s) {
  el.meterFill.style.width = Math.round(s.steadiness * 100) + '%';
  el.meterFill.classList.toggle('ok', s.steady);
  el.guide.classList.toggle('steady', s.steady);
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
