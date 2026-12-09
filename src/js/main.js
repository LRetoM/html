import { DEBUG, STABILIZER } from './config.js';
import { Stabilizer } from './stabilizer.js';
import { openCamera, closeCamera, setTorch, describeCameraError, wakeLock } from './camera.js';
import { loadOcr, readLines } from './ocr.js';
import { ScanDocument } from './scan-document.js';
import * as ui from './ui.js';

const { el } = ui;
const doc = new ScanDocument();

const app = {
  running: false,
  paused: false,          // camera released while the page is in the background
  phase: 'idle',          // idle | aim | ocr
  loopGen: 0,
  cam: null,
  torchOn: false,
  lastOcrMs: 0,
  lastStab: null,
};

const stabilizer = new Stabilizer(el.video, s => {
  app.lastStab = s;
  ui.showStability(s);
  if (app.phase === 'aim' && !s.steady && s.movingFor > STABILIZER.nagMs && el.status.dataset.tone !== 'warn') {
    ui.setStatus('Hold steady over the page…', 'warn');
  }
  if (DEBUG) renderDebug();
});

// ---------- text ----------

let renderPending = false;
function render() {
  if (document.activeElement === el.out && doc.edit) { renderPending = true; return; }  // never jump the caret
  renderPending = false;
  const text = doc.toText(el.join.checked);
  ui.showText(text, doc.stats(text), !!doc.edit);
}

// ---------- scanning ----------

async function start() {
  ui.setBusy(true);
  ui.setStatus('Starting camera…', 'busy');
  try {
    const ocrReady = loadOcr((label, p) => {
      if (app.phase === 'idle') { ui.setStatus(label + '…', 'busy'); ui.setProgress(p); }
    });
    ocrReady.catch(() => {});                       // handled below; avoids an unhandled rejection
    await startCamera();
    ui.setStatus('Loading text recognition…', 'busy');
    await ocrReady;
    app.running = true;
    app.paused = false;
    ui.setRunning(true);
    ui.setStatus('Point the camera at a page', 'info');
    scanLoop();
  } catch (e) {
    stopCamera();
    ui.setStatus(describeCameraError(e), 'error');
  } finally {
    ui.setBusy(false);
  }
}

function stop(message = 'Stopped – your text is saved below', tone = 'idle') {
  app.running = false;
  app.paused = false;
  app.loopGen++;
  stopCamera();
  ui.setRunning(false);
  ui.setReading(false);
  ui.setStatus(message, tone);
  app.phase = 'idle';
}

async function startCamera() {
  app.cam = await openCamera(el.video, {
    onEnded: () => { if (app.running && !app.paused) stop('Camera disconnected – tap Start to continue', 'error'); },
  });
  app.torchOn = false;
  ui.setTorch({ available: app.cam.torch, on: false });
  ui.setAspect(el.video.videoWidth, el.video.videoHeight);
  ui.setLive(true);
  stabilizer.start();
  wakeLock.acquire();
}

function stopCamera() {
  stabilizer.stop();
  closeCamera(app.cam, el.video);
  app.cam = null;
  ui.setLive(false);
  wakeLock.release();
}

async function scanLoop() {
  const gen = ++app.loopGen;                       // a restarted scan supersedes an old loop
  const alive = () => app.running && gen === app.loopGen;
  while (alive()) {
    app.phase = 'aim';
    const frame = await stabilizer.captureSharpest();
    if (!frame || !alive()) break;

    app.phase = 'ocr';
    ui.setReading(true);
    const t0 = performance.now();
    let lines;
    try { lines = await readLines(frame); }
    catch (e) { console.warn('[ocr]', e); continue; }
    finally { ui.setReading(false); }
    app.lastOcrMs = performance.now() - t0;
    if (!alive()) break;

    const r = doc.ingest(lines);
    if (r.kind === 'empty') ui.setStatus('No text in view – move closer or add light', 'warn');
    else if (r.kind === 'added') { ui.setStatus(`Reading page ${r.page} · +${r.added} lines`, 'reading'); render(); }
    else if (r.kind === 'captured') { ui.setStatus('Page captured – turn the page', 'done'); ui.haptic(30); }
  }
  if (gen === app.loopGen) app.phase = 'idle';
}

// Release the camera in the background (battery, privacy), resume when the page is visible again.
document.addEventListener('visibilitychange', async () => {
  if (!app.running) return;
  if (document.hidden) {
    if (app.cam) { app.paused = true; stopCamera(); }
  } else if (app.paused) {
    app.paused = false;
    try {
      await startCamera();
      ui.setStatus('Point the camera at a page', 'info');
    } catch (e) {
      stop(describeCameraError(e), 'error');
    }
  }
});

el.video.addEventListener('resize', () => ui.setAspect(el.video.videoWidth, el.video.videoHeight));

// ---------- controls ----------

el.toggle.addEventListener('click', () => (app.running ? stop() : start()));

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

el.clear.addEventListener('click', () => {
  const snapshot = doc.clear();
  render();
  ui.toast('Text cleared', { action: 'Undo', onAction: () => { doc.restore(snapshot); render(); } });
});

// ---------- debug overlay (?debug) ----------

function renderDebug() {
  const s = app.lastStab;
  if (!s) return;
  ui.setDebug([
    `video  ${s.width}×${s.height}  ${s.fps.toFixed(0)} fps`,
    `motion ${s.motion.toFixed(2)}  avg ${s.avg.toFixed(2)}  [${STABILIZER.steadyBelow}/${STABILIZER.movingAbove}]`,
    `shift  ${s.dx.toFixed(2)}, ${s.dy.toFixed(2)}  res ${s.rel.toFixed(2)}`,
    `state  ${s.steady ? 'steady' : 'moving'}  phase ${app.phase}`,
    `sharp  ${s.sharp.toFixed(0)}${s.frames ? `  best ${s.best.toFixed(0)} n${s.frames}` : ''}`,
    `ocr    ${app.lastOcrMs.toFixed(0)} ms`,
  ].join('\n'));
}

// ---------- init ----------

ui.showDebug(DEBUG);
doc.load();
render();
if (!doc.isEmpty) ui.setStatus('Welcome back – your text is below. Tap Start to continue.', 'idle');
