import { DEBUG, ENGINE, PHOTO, APP_VERSION } from './config.js?v=0.6.0';
import { CameraEngine } from './camera-engine.js?v=0.6.0';
import { PhotoCapture } from './photo.js?v=0.6.0';
import { PageMap } from './page-map.js?v=0.6.0';
import { openCamera, closeCamera, setTorch, describeCameraError, wakeLock } from './camera.js?v=0.6.0';
import { loadOcr, readLines, getLanguages, setLanguages, engineCount } from './ocr.js?v=0.6.0';
import { ScanDocument } from './scan-document.js?v=0.6.0';
import { initPdfDialog, openPdfDialog } from './pdf-dialog.js?v=0.6.0';
import { initLangDialog, languageLabel } from './lang-dialog.js?v=0.6.0';
import * as ui from './ui.js?v=0.6.0';

const { el } = ui;
const doc = new ScanDocument();
const map = new PageMap();

const app = {
  running: false,
  userPaused: false,      // pause button: camera stays on, nothing is read
  suspended: false,       // camera released while the page is in the background
  starting: false,        // camera on, OCR engine still loading
  startToken: 0,
  phase: 'idle',          // idle | aim | ocr | paused
  loopGen: 0,
  cam: null,
  photo: null,            // PhotoCapture where supported
  torchOn: false,
  needPhoto: false,       // last reading left unsure lines → next one from a background photo
  lastOcrMs: 0,
  lastSource: '',
  lastStats: null,
  completeFor: null,      // page number the "page complete" feedback was given for
  resumeWaiters: [],
};

const engine = new CameraEngine(el.video, el.view, {
  onStats: s => {
    app.lastStats = s;
    ui.showStability(s);
    if (app.phase === 'aim' && s.waitingMs > ENGINE.nagMs && el.status.dataset.tone !== 'warn') {
      ui.setStatus('Hold the phone a little steadier…', 'warn');
    }
    if (DEBUG) renderDebug();
  },
  drawOverlay: (ctx, toScreen) => { if (!app.userPaused) map.draw(ctx, toScreen); },
});

// ---------- text ----------

let renderPending = false;
function render() {
  if (document.activeElement === el.out && doc.edit) { renderPending = true; return; }  // never jump the caret
  renderPending = false;
  const text = doc.toText(el.join.checked);
  ui.showText(text, doc.stats(text), !!doc.edit);
}

// ---------- start / stop ----------

async function start() {
  const token = ++app.startToken;
  const cancelled = () => token !== app.startToken;
  ui.setBusy(true);
  ui.setStatus('Starting camera…', 'busy');
  try {
    const ocrReady = loadOcr((label, p) => {
      if (app.phase === 'idle' && !cancelled()) { ui.setStatus(label + '…', 'busy'); ui.setProgress(p); }
    });
    ocrReady.catch(() => {});                       // handled below; avoids an unhandled rejection
    await startCamera();
    if (cancelled()) return;
    // while the OCR engine loads (first time: a few MB), the button cancels the start
    app.starting = true;
    ui.setBusy(false);
    ui.setStarting(true);
    ui.showReadout('loading');
    ui.setStatus('Loading text recognition…', 'busy');
    await ocrReady;
    if (cancelled()) return;
    app.starting = false;
    ui.setStarting(false);
    app.running = true;
    app.suspended = false;
    app.userPaused = false;
    app.completeFor = null;
    ui.setRunning(true);
    ui.setStatus('Point the camera at a page', 'info');
    scanLoop();
  } catch (e) {
    if (cancelled()) return;
    app.starting = false;
    ui.setStarting(false);
    stopCamera();
    ui.setStatus(describeCameraError(e), 'error');
  } finally {
    if (!cancelled()) ui.setBusy(false);
  }
}

/** Cancels a start that is still loading the OCR engine. */
function cancelStart() {
  app.startToken++;
  app.starting = false;
  ui.setStarting(false);
  ui.setBusy(false);
  stopCamera();
  ui.setStatus('Cancelled – tap Start to try again', 'idle');
}

function stop(message = 'Stopped – your text is saved below', tone = 'idle') {
  app.running = false;
  app.suspended = false;
  app.userPaused = false;
  app.loopGen++;
  releaseWaiters();
  stopCamera();
  ui.setRunning(false);
  ui.setReading(false);
  ui.setStatus(message, tone);
  app.phase = 'idle';
}

/** Pause: the camera keeps running, but nothing is read until resume. */
function pause() {
  if (!app.running || app.userPaused) return;
  app.userPaused = true;
  app.phase = 'paused';
  engine.setCapturing(false);                     // a running OCR pass is discarded when it returns
  ui.setReading(false);
  ui.setPaused(true);
  ui.setStatus('Paused – nothing is being read', 'idle');
}

function resume() {
  if (!app.running || !app.userPaused) return;
  app.userPaused = false;
  app.completeFor = null;
  engine.setCapturing(true);
  ui.setPaused(false);
  const page = doc.pages.length;
  ui.setStatus(page ? `Continuing – hold the camera over page ${page} or the next one` : 'Point the camera at a page', 'info');
  releaseWaiters();
}

const waitForResume = () => new Promise(r => app.resumeWaiters.push(r));
function releaseWaiters() { app.resumeWaiters.splice(0).forEach(r => r()); }

async function startCamera() {
  app.cam = await openCamera(el.video, {
    onEnded: () => { if (app.running && !app.suspended) stop('Camera disconnected – tap Start to continue', 'error'); },
  });
  app.torchOn = false;
  ui.setTorch({ available: app.cam.torch, on: false });
  ui.setAspect(el.video.videoWidth, el.video.videoHeight);
  ui.setLive(true);
  engine.setCapturing(!app.userPaused);
  engine.start();
  wakeLock.acquire();
  app.photo = null;
  if (PhotoCapture.supported(app.cam.track)) {
    const photo = new PhotoCapture(app.cam.track);
    photo.prepare().then(() => { if (app.cam?.track === photo.track) app.photo = photo; });
  }
}

function stopCamera() {
  engine.stop();
  closeCamera(app.cam, el.video);
  app.cam = null;
  app.photo = null;
  ui.setLive(false);
  wakeLock.release();
}

// ---------- scanning ----------

/** Background photo when it can help (unsure lines left) and the device handles it well. */
function wantPhoto() {
  const p = app.photo;
  if (!p?.usable || app.torchOn) return false;   // the photo pipeline may switch the torch off
  if (map.entries.length < 3) return false;      // photos are placed by matching text already on the map
  return PHOTO.mode === 'always' || app.needPhoto;
}

async function scanLoop() {
  const gen = ++app.loopGen;                       // a restarted scan supersedes an old loop
  const alive = () => app.running && gen === app.loopGen;
  while (alive()) {
    if (app.userPaused) { await waitForResume(); continue; }

    app.phase = 'aim';
    let shot = null;
    if (wantPhoto()) shot = await engine.takePhotoShot(app.photo);
    if (!alive()) break;
    if (!shot && !app.userPaused) shot = await engine.takeShot();
    if (!alive()) break;
    if (!shot || app.userPaused) continue;

    app.phase = 'ocr';
    ui.setReading(true);
    const t0 = performance.now();
    let lines;
    try { lines = await readLines(shot.canvas); }
    catch (e) { if (e?.name !== 'AbortError') console.warn('[ocr]', e); continue; }
    finally { ui.setReading(false); }
    app.lastOcrMs = performance.now() - t0;
    app.lastSource = shot.source;
    if (!alive()) break;
    if (app.userPaused) continue;                  // paused while reading: discard this frame

    handleReading(shot, lines);
  }
  if (gen === app.loopGen) app.phase = 'idle';
}

function handleReading(shot, lines) {
  const video = { w: engine.vw, h: engine.vh };
  if (shot.source === 'photo') {
    // place the photo on the page by its text; unusable photos never reach the text
    const fit = map.fitPhoto(lines);
    if (!fit) { app.photo?.mismatch(); return; }
    app.photo?.ok();
    if (1 / fit.s < PHOTO.minGain) app.photo?.disable('photo is not sharper than the video');
    lines = map.placePhoto(lines, fit, shot, video);
  } else if (!map.project(lines, shot)) {
    // page positions (also re-aligns the marks by the text that is already known)
    map.reset(map.page, false);
    map.project(lines, shot);
  }
  const result = doc.ingest(lines);
  if (result.page && result.page !== map.page) {
    map.reset(result.page);                         // new page (or back to another one)
    if (shot.source !== 'photo') map.project(lines, shot);
  }
  map.merge(lines, result.states, shot, video);
  const progress = map.progress();
  app.needPhoto = progress.unsure > 0;
  if (result.added || result.improved) render();
  showResult(result, progress);
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function showResult(r, p) {
  ui.showReadout(p);
  const total = p.good + p.unsure;
  const page = r.page || map.page || doc.pages.length || 1;
  const before = r.kind === 'revisit' ? ' (scanned before)' : '';

  if (!total) {
    ui.setStatus(p.cutOff ? 'Text is cut off at the edge – move the camera so the lines are fully in view'
      : 'No text in view – move closer or add light', 'warn');
    return;
  }
  if (p.unsure === 0 && p.cutOff) {
    if (app.completeFor === page) app.completeFor = null;
    ui.setStatus(`Page ${page}${before} · all ${total} lines read so far – part of the page is outside the image: move the camera to include it`, 'reading');
    return;
  }
  if (p.unsure === 0) {
    ui.setStatus(`Page ${page}${before} is completely read ✓ – continue with the next page`, 'done');
    if (app.completeFor !== page) { app.completeFor = page; ui.haptic(40); }
    return;
  }
  const changes = [r.added && `+${plural(r.added, 'line')}`, r.improved && `${plural(r.improved, 'line')} improved`].filter(Boolean);
  ui.setStatus(`Page ${page}${before} · ${p.good} of ${total} read${changes.length ? ' · ' + changes.join(', ') : ''} – hold over the ${p.unsure === 1 ? 'yellow line' : 'yellow lines'}`, 'reading');
}

// Release the camera in the background (battery, privacy), resume when the page is visible again.
document.addEventListener('visibilitychange', async () => {
  if (!app.running) return;
  if (document.hidden) {
    if (app.cam) { app.suspended = true; stopCamera(); }
  } else if (app.suspended) {
    app.suspended = false;
    try {
      await startCamera();
      ui.setRunning(true);                         // re-enable pause, readout
      if (app.userPaused) ui.setPaused(true);
      else ui.setStatus('Point the camera at a page', 'info');
    } catch (e) {
      stop(describeCameraError(e), 'error');
    }
  }
});

// Portrait ⇄ landscape: the camera frame rotates with the device. Some browsers report the new
// frame size late, so re-check shortly after the orientation event as well.
const syncAspect = () => ui.setAspect(el.video.videoWidth, el.video.videoHeight);
el.video.addEventListener('resize', syncAspect);
const onOrientation = () => { syncAspect(); setTimeout(syncAspect, 350); setTimeout(syncAspect, 1000); };
if (screen.orientation?.addEventListener) screen.orientation.addEventListener('change', onOrientation);
else window.addEventListener('orientationchange', onOrientation);

// ---------- controls ----------

el.toggle.addEventListener('click', () => (app.running ? stop() : app.starting ? cancelStart() : start()));
el.pause.addEventListener('click', () => (app.userPaused ? resume() : pause()));
el.pausedBadge.addEventListener('click', resume);

// Space bar pauses / continues (desktop), unless typing.
document.addEventListener('keydown', e => {
  if (e.code !== 'Space' || !app.running || e.repeat) return;
  const t = e.target;
  if (t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(t.tagName))) return;
  if (document.querySelector('dialog[open]')) return;
  e.preventDefault();
  app.userPaused ? resume() : pause();
});

el.torch.addEventListener('click', async () => {
  if (!app.cam) return;
  try {
    await setTorch(app.cam, !app.torchOn);
    app.torchOn = !app.torchOn;
    ui.setTorch({ available: true, on: app.torchOn });
  } catch {
    ui.setTorch({ available: false, on: false });
    ui.toast('Flashlight is not available on this camera');
  }
});

el.join.addEventListener('change', render);

el.out.addEventListener('input', () => {
  doc.setManualText(el.out.value);
  el.editHint.hidden = false;
});
el.out.addEventListener('blur', () => { if (renderPending) render(); });

el.copy.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(el.out.value);
  } catch {
    el.out.select();
    document.execCommand('copy');                  // fallback for older browsers
  }
  ui.toast('Copied to clipboard');
});

el.save.addEventListener('click', () => {
  const url = URL.createObjectURL(new Blob([el.out.value], { type: 'text/plain;charset=utf-8' }));
  const a = Object.assign(document.createElement('a'), {
    href: url,
    download: `book-scan-${new Date().toISOString().slice(0, 10)}.txt`,
  });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
});

if (typeof navigator.share === 'function') {
  el.share.hidden = false;
  el.share.addEventListener('click', async () => {
    try { await navigator.share({ title: 'Book scan', text: el.out.value }); }
    catch (e) { if (e?.name !== 'AbortError') ui.toast('Sharing failed'); }
  });
}

// The PDF uses the raw lines (best paragraph detection) unless the text was edited by hand.
initPdfDialog(() => (doc.edit ? el.out.value : doc.toText(false)));
el.pdf.addEventListener('click', openPdfDialog);

el.clear.addEventListener('click', () => {
  const snapshot = doc.clear();
  map.reset(null, false);
  ui.showReadout(app.running && !app.userPaused ? 'waiting' : null);
  render();
  ui.toast('Text cleared', { action: 'Undo', onAction: () => { doc.restore(snapshot); render(); } });
});

// ---------- languages ----------

el.langLabel.textContent = languageLabel(getLanguages());
initLangDialog({
  get: getLanguages,
  onChange: codes => {
    const changed = setLanguages(codes);
    el.langLabel.textContent = languageLabel(getLanguages());
    if (!changed) return;
    ui.toast(`Languages: ${languageLabel(getLanguages())}`);
    if (!app.running) return;
    loadOcr((label, p) => { ui.setStatus(label + '…', 'busy'); ui.setProgress(p); })
      .then(() => { if (app.running && !app.userPaused) ui.setStatus('Languages ready – point the camera at a page', 'info'); })
      .catch(e => ui.setStatus(e?.message || 'Language data could not be loaded', 'error'));
  },
});

// ---------- debug overlay (?debug) ----------

function renderDebug() {
  const s = app.lastStats;
  if (!s) return;
  const photo = app.photo ? (app.photo.usable ? `on (${app.photo.taken} taken, ${app.photo.used} used)` : `off: ${app.photo.disabledReason}`) : 'not supported';
  ui.setDebug([
    `video  ${s.width}×${s.height}`,
    `motion ${Number.isFinite(s.speed) ? s.speed.toFixed(1) : 'lost'} px/frame  [max ${ENGINE.maxSpeed}]  ${s.tracked} patches  ${s.costMs.toFixed(1)} ms`,
    `path   ${s.P.x.toFixed(0)}, ${s.P.y.toFixed(0)}  eis ${(s.P.x - s.S.x).toFixed(0)}, ${(s.P.y - s.S.y).toFixed(0)}`,
    `frame  quality ${(s.quality * 100).toFixed(0)}%  wait ${Math.round(s.waitingMs)} ms`,
    `ocr    ${app.lastOcrMs.toFixed(0)} ms  ${app.lastSource || '-'}  engines ${engineCount()}`,
    `photo  ${photo}`,
    `marks  ${map.entries.length} lines  page ${map.page ?? '-'}  frame ${map.frameId}`,
  ].join('\n'));
}

// ---------- init ----------

ui.showDebug(DEBUG);
ui.setVersion(APP_VERSION);
doc.load();
render();
if (!doc.isEmpty) ui.setStatus('Welcome back – your text is below. Tap Start to continue.', 'idle');
