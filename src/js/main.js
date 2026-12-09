import { DEBUG, ENGINE, PHOTO, OCR, APP_VERSION } from './config.js?v=0.7.1';
import { CameraEngine } from './camera-engine.js?v=0.7.1';
import { PhotoCapture } from './photo.js?v=0.7.1';
import { PageMap } from './page-map.js?v=0.7.1';
import { openCamera, closeCamera, setTorch, describeCameraError, wakeLock } from './camera.js?v=0.7.1';
import { loadOcr, readLines, getLanguages, setLanguages, engineCount } from './ocr.js?v=0.7.1';
import { ScanDocument } from './scan-document.js?v=0.7.1';
import { initPdfDialog, openPdfDialog } from './pdf-dialog.js?v=0.7.1';
import { initLangDialog, languageLabel } from './lang-dialog.js?v=0.7.1';
import * as ui from './ui.js?v=0.7.1';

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
  needPhoto: false,       // a line failed twice → next reading from a background photo
  scale: { video: 1, photo: 1 },   // OCR scale per source, adapted to the measured line height
  lastOcrMs: 0,
  lastWaitMs: 0,
  lastMergeMs: 0,
  lastRegion: '',
  lastSource: '',
  lastStats: null,
  completeFor: null,      // page number the "page complete" feedback was given for
  resumeWaiters: [],
};

const engine = new CameraEngine(el.video, el.view, {
  onStats: s => {
    app.lastStats = s;
    ui.showFrameQuality(s);
    if (app.phase === 'aim' && s.waitingMs > ENGINE.nagMs && el.status.dataset.icon !== 'hold') ui.setState('hold');
    if (DEBUG) renderDebug();
  },
  drawOverlay: (ctx, toScreen, W, H, t) => { if (!app.userPaused) map.drawBand(ctx, toScreen, W, H, t); },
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
  ui.setStatus('Starting', 'busy', 'busy');
  try {
    const ocrReady = loadOcr((label, p) => {
      if (app.phase === 'idle' && !cancelled()) { ui.setStatus('Loading', 'busy', 'busy'); ui.setProgress(p); }
    });
    ocrReady.catch(() => {});                       // handled below; avoids an unhandled rejection
    await startCamera();
    if (cancelled()) return;
    // while the OCR engine loads (first time: a few MB), the button cancels the start
    app.starting = true;
    ui.setBusy(false);
    ui.setStarting(true);
    ui.setStatus('Loading', 'busy', 'busy');
    await ocrReady;
    if (cancelled()) return;
    app.starting = false;
    ui.setStarting(false);
    app.running = true;
    app.suspended = false;
    app.userPaused = false;
    app.completeFor = null;
    ui.setRunning(true);
    ui.setState('look');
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
  ui.setStatus('Cancelled', 'idle');
}

function stop(message = 'Stopped', tone = 'idle') {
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
  ui.setState('paused');
}

function resume() {
  if (!app.running || !app.userPaused) return;
  app.userPaused = false;
  app.completeFor = null;
  engine.setCapturing(true);
  ui.setPaused(false);
  ui.setState('look');
  releaseWaiters();
}

const waitForResume = () => new Promise(r => app.resumeWaiters.push(r));
function releaseWaiters() { app.resumeWaiters.splice(0).forEach(r => r()); }

async function startCamera() {
  app.cam = await openCamera(el.video, {
    onEnded: () => { if (app.running && !app.suspended) stop('Camera lost', 'error'); },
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
  return PHOTO.mode === 'always' || app.needPhoto;  // only for a line that failed twice
}

async function scanLoop() {
  const gen = ++app.loopGen;                       // a restarted scan supersedes an old loop
  const alive = () => app.running && gen === app.loopGen;
  while (alive()) {
    if (app.userPaused) { await waitForResume(); continue; }

    app.phase = 'aim';
    const tWait = performance.now();
    let shot = null;
    if (wantPhoto()) shot = await engine.takePhotoShot(app.photo);
    if (!alive()) break;
    if (!shot && !app.userPaused) shot = await engine.takeShot();
    if (!alive()) break;
    if (!shot || app.userPaused) continue;

    app.phase = 'ocr';
    app.lastWaitMs = performance.now() - tWait;
    ui.setReading(true);
    const t0 = performance.now();
    const opts = readOptions(shot);
    let lines;
    try { lines = await readLines(shot.canvas, opts); }
    catch (e) { if (e?.name !== 'AbortError') console.warn('[ocr]', e); continue; }
    finally { ui.setReading(false); }
    app.lastOcrMs = performance.now() - t0;
    app.lastSource = shot.source;
    if (!alive()) break;
    if (app.userPaused) continue;                  // paused while reading: discard this frame

    const tm = performance.now();
    handleReading(shot, lines, opts);
    app.lastMergeMs = performance.now() - tm;
  }
  if (gen === app.loopGen) app.phase = 'idle';
}

/**
 * What to read in a shot: only the part below the green band (everything above is done), scaled
 * so that text lines are ~38 px tall – big print is read several times faster that way.
 */
function readOptions(shot) {
  const H = shot.canvas.height;
  const k = H / engine.vh;                         // shot px per video px (video shots)
  let y0 = 0;
  const L = map.lastLayout;
  if (shot.source === 'video' && L && L.band !== null && L.total && !L.done) {
    const vy = map.toVideoY(L.band - L.lineH * 1.5, shot);   // one line of overlap above the band
    if (vy !== null) y0 = Math.max(0, Math.min(H * 0.85, vy * k));
  }
  app.lastRegion = y0 > 0 ? `${Math.round((1 - y0 / H) * 100)}% of frame` : 'full frame';
  return { y0, y1: H, scale: app.scale[shot.source] };
}

/** Next scale from the measured line height (never enlarges small print). */
function adaptScale(shot, lines, opts) {
  const hs = lines.filter(l => l.valid).map(l => l.height).sort((a, b) => a - b);
  if (hs.length < 3) return;
  const med = hs[hs.length >> 1];
  app.scale[shot.source] = Math.max(OCR.minScale, Math.min(1, OCR.targetLineHeight / med));
}

function handleReading(shot, lines, opts) {
  const video = { w: engine.vw, h: engine.vh };
  adaptScale(shot, lines, opts);
  if (shot.source === 'photo') {
    // place the photo on the page by its text; unusable photos never reach the text
    const fit = map.fitPhoto(lines);
    if (!fit) { app.photo?.mismatch(); app.needPhoto = false; return; }
    app.photo?.ok();
    if (1 / fit.s < PHOTO.minGain) app.photo?.disable('photo is not sharper than the video');
    lines = map.placePhoto(lines, fit, shot, video);
  } else if (!map.project(lines, shot)) {
    // page positions (also re-aligns the tint by the text that is already known)
    map.reset(map.page, false);
    map.project(lines, shot);
  }
  const result = doc.ingest(lines);
  if (result.page && result.page !== map.page) {
    map.reset(result.page);                         // new page (or back to another one)
    if (shot.source !== 'photo') map.project(lines, shot);
  }
  const k = shot.canvas.height / engine.vh;
  const region = shot.source === 'video' ? { y0: opts.y0 / k, y1: opts.y1 / k } : null;
  map.merge(lines, result.states, shot, video, region);
  const L = map.update();
  app.needPhoto = !!(L.block && !L.block.gap && L.block.tries >= 2);
  // sharpness is measured where the next line to read is
  const fy = L.block ? (L.block.box.y0 + L.block.box.y1) / 2 : L.band !== null ? L.band + L.lineH : null;
  engine.setFocus(fy === null ? null : { y: fy, offset: map.offset, epoch: map.engineEpoch });
  if (result.added || result.improved) render();
  showProgress(L, result);
}

/** One state at a time, icon first – see ui.setState. */
function showProgress(L, r) {
  const p = { good: L.good, total: L.total };
  if (!L.total) { ui.setState(L.cutBelow ? 'down' : L.cutAbove ? 'up' : r.kind === 'empty' ? 'closer' : 'look'); return; }
  if (L.twoPages) { ui.setState('onepage', p); return; }
  if (L.done) {
    ui.setState('done', p);
    if (app.completeFor !== map.page) { app.completeFor = map.page; ui.flashDone(); ui.haptic(40); }
    return;
  }
  if (app.completeFor === map.page) app.completeFor = null;
  if (L.block) { ui.setState('hold', p); return; }
  if (L.cutBelow) { ui.setState('down', p); return; }
  if (L.cutAbove) { ui.setState('up', p); return; }
  ui.setState('reading', p);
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
      else ui.setState('look');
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
  if (app.running && !app.userPaused) ui.setState('look');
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
    loadOcr((label, p) => { ui.setStatus('Loading', 'busy', 'busy'); ui.setProgress(p); })
      .then(() => { if (app.running && !app.userPaused) ui.setState('look'); })
      .catch(e => ui.setStatus(e?.message || 'Language data could not be loaded', 'error'));
  },
});

// ---------- debug overlay (?debug) ----------

function renderDebug() {
  const s = app.lastStats;
  if (!s) return;
  const L = map.lastLayout;
  const photo = app.photo ? (app.photo.usable ? `on (${app.photo.taken}/${app.photo.used})` : 'off') : 'n/a';
  ui.setDebug([
    `frame  ${s.costMs.toFixed(1)} ms  ${s.tracked} patches  q ${(s.quality * 100).toFixed(0)}%`,
    `pass   wait ${app.lastWaitMs.toFixed(0)}  ocr ${app.lastOcrMs.toFixed(0)}  merge ${app.lastMergeMs.toFixed(0)} ms`,
    `read   ${app.lastSource || '-'} ${app.lastRegion}  scale ${app.scale.video.toFixed(2)}  ×${engineCount()}  photo ${photo}`,
    `page   ${L ? `${L.good}/${L.total}${L.done ? ' done' : L.block ? ' hold' : ''}` : '-'}`,
  ].join('\n'));
}

// ---------- init ----------

ui.showDebug(DEBUG);
ui.setVersion(APP_VERSION);
doc.load();
render();
if (!doc.isEmpty) ui.setStatus('Tap Start to continue', 'idle');
