import { STABILIZER as C } from './config.js';

/**
 * Software stabilizer.
 *
 * The browser cannot use the phone's optical stabilizer, so this does what camera apps do in software:
 *  1. Motion estimation – ~15× per second on a tiny, blurred, brightness-normalised grayscale frame.
 *     It finds the global shift between frames (exhaustive ±R search + parabolic sub-pixel fit),
 *     so hand tremor reads as "small shift" instead of "every pixel changed".
 *  2. Smoothing + hysteresis – steady only after staying calm for `settleMs`; moving only above a
 *     clearly higher threshold. No flicker.
 *  3. Sharpest-frame selection – while steady, every frame gets a sharpness score and the sharpest
 *     one of a short window is kept at full resolution for OCR.
 *
 * All buffers and canvases are allocated once per video size and reused.
 */
export class Stabilizer {
  /** @param {HTMLVideoElement} video  @param {(s: object) => void} onUpdate */
  constructor(video, onUpdate = () => {}) {
    this.video = video;
    this.onUpdate = onUpdate;

    this.motionCv = document.createElement('canvas');
    this.motionCtx = this.motionCv.getContext('2d', { willReadFrequently: true });
    this.sharpCv = document.createElement('canvas');
    this.sharpCtx = this.sharpCv.getContext('2d', { willReadFrequently: true });
    /** Full-resolution frame handed to OCR. */
    this.frame = document.createElement('canvas');
    this.frameCtx = this.frame.getContext('2d');

    this.gen = 0;
    this.collector = null;
    this.reset();
  }

  reset() {
    this.vw = 0; this.vh = 0;
    this.hasPrev = false;
    this.lastT = 0;
    this.ema = C.movingAbove;
    this.state = 'moving';
    this.lowSince = 0;
    this.movingSince = 0;
    this.v = 0; this.dx = 0; this.dy = 0; this.rel = 0; this.sharp = 0; this.fps = 0;
    // Tracking: accumulated image displacement in video pixels. `epoch` changes whenever the
    // motion could not be followed (fast move, gap, rotation) – positions from an older epoch
    // can no longer be mapped onto the current image.
    this.trackX = 0; this.trackY = 0;
    this.epoch = (this.epoch || 0) + 1;
  }

  /** Starts sampling frames (requestVideoFrameCallback where available, else requestAnimationFrame). */
  start() {
    const gen = ++this.gen;
    const video = this.video;
    const useVFC = typeof video.requestVideoFrameCallback === 'function';
    const next = () => (useVFC ? video.requestVideoFrameCallback(tick) : requestAnimationFrame(tick));
    const tick = () => {
      if (gen !== this.gen) return;
      const t = performance.now();
      if (t - this.lastT >= C.sampleMs) {
        try { this.sample(t); } catch (e) { console.warn('[stabilizer]', e); }
      }
      next();
    };
    this.reset();
    this.lastT = performance.now();
    next();
  }

  stop() {
    this.gen++;
    this.cancelCapture();
  }

  /**
   * Resolves with the sharpest steady frame, or null if cancelled.
   * @returns {Promise<{canvas: HTMLCanvasElement, trackX: number, trackY: number, epoch: number} | null>}
   */
  captureSharpest() {
    this.cancelCapture();
    return new Promise(resolve => { this.collector = { resolve, best: -1, n: 0, t0: 0, shot: null }; });
  }

  /** Displacement of the image since a capture, in that capture's frame pixels (null = lost track). */
  offsetSince(shot) {
    if (!shot || shot.epoch !== this.epoch || !this.vw) return null;
    const k = shot.canvas.width / this.vw;
    return { x: (this.trackX - shot.trackX) * k, y: (this.trackY - shot.trackY) * k };
  }

  cancelCapture() {
    if (this.collector) { const c = this.collector; this.collector = null; c.resolve(null); }
  }

  // ---------- internals ----------

  setup() {
    const video = this.video;
    this.vw = video.videoWidth; this.vh = video.videoHeight;
    const portrait = this.vh > this.vw;
    this.w = portrait ? 48 : 64; this.h = portrait ? 64 : 48;
    this.motionCv.width = this.w; this.motionCv.height = this.h;
    const n = this.w * this.h;
    this.prev = new Float32Array(n); this.cur = new Float32Array(n); this.tmp = new Float32Array(n);
    this.costs = new Float32Array((2 * C.searchR + 1) ** 2);
    this.hasPrev = false;

    // Sharpness probe: native-resolution centre crop (1:1 pixels, so blur is measured honestly).
    this.sharpCv.width = Math.min(portrait ? 240 : 320, this.vw);
    this.sharpCv.height = Math.min(portrait ? 320 : 240, this.vh);

    const scale = Math.min(1, C.maxSide / Math.max(this.vw, this.vh));
    this.frame.width = Math.round(this.vw * scale);   // resizing clears the canvas …
    this.frame.height = Math.round(this.vh * scale);
    if (this.collector) Object.assign(this.collector, { best: -1, n: 0, t0: 0, shot: null }); // … so restart the window
    this.epoch++;                                      // new geometry: old positions are meaningless
  }

  /** Draws the frame small → luma → 3×3 box blur → subtract mean. Returns mean absolute contrast. */
  grayFrame(dst) {
    const { w, h, tmp } = this;
    this.motionCtx.drawImage(this.video, 0, 0, w, h);
    const d = this.motionCtx.getImageData(0, 0, w, h).data;
    for (let i = 0, p = 0; i < tmp.length; i++, p += 4) tmp[i] = (d[p] * 77 + d[p + 1] * 150 + d[p + 2] * 29) >> 8;

    for (let y = 0; y < h; y++) {                        // horizontal pass tmp → dst
      const r = y * w;
      for (let x = 0; x < w; x++) {
        const l = x > 0 ? x - 1 : x, rr = x < w - 1 ? x + 1 : x;
        dst[r + x] = (tmp[r + l] + tmp[r + x] + tmp[r + rr]) / 3;
      }
    }
    let mean = 0;
    for (let y = 0; y < h; y++) {                        // vertical pass dst → tmp
      const u = (y > 0 ? y - 1 : y) * w, c = y * w, dn = (y < h - 1 ? y + 1 : y) * w;
      for (let x = 0; x < w; x++) {
        const v = (dst[u + x] + dst[c + x] + dst[dn + x]) / 3;
        tmp[c + x] = v; mean += v;
      }
    }
    mean /= tmp.length;
    let contrast = 0;
    for (let i = 0; i < tmp.length; i++) { const v = tmp[i] - mean; dst[i] = v; contrast += Math.abs(v); }
    return contrast / tmp.length;
  }

  /** Global shift between prev and cur frame. */
  estimateShift() {
    const { prev: a, cur: b, w, h, costs } = this;
    const R = C.searchR, side = 2 * R + 1, n = (w - 2 * R) * (h - 2 * R);
    let best = Infinity, bx = 0, by = 0;
    for (let dy = -R; dy <= R; dy++) {
      for (let dx = -R; dx <= R; dx++) {
        let s = 0;
        for (let y = R; y < h - R; y++) {
          const ra = y * w, rb = (y + dy) * w + dx;
          for (let x = R; x < w - R; x++) s += Math.abs(a[ra + x] - b[rb + x]);
        }
        s /= n;
        costs[(dy + R) * side + dx + R] = s;
        if (s < best) { best = s; bx = dx; by = dy; }
      }
    }
    const atEdge = Math.abs(bx) === R || Math.abs(by) === R;
    let fx = bx, fy = by;
    if (!atEdge) {                                       // parabolic sub-pixel refinement
      const c = (x, y) => costs[(y + R) * side + x + R];
      const dX = c(bx - 1, by) - 2 * best + c(bx + 1, by);
      const dY = c(bx, by - 1) - 2 * best + c(bx, by + 1);
      if (dX > 1e-6) fx += 0.5 * (c(bx - 1, by) - c(bx + 1, by)) / dX;
      if (dY > 1e-6) fy += 0.5 * (c(bx, by - 1) - c(bx, by + 1)) / dY;
    }
    return { dx: fx, dy: fy, res: best, atEdge };
  }

  /** Sharpness = mean squared Laplacian of a native-resolution centre crop. */
  sharpness() {
    const { sharpCv, sharpCtx } = this, w = sharpCv.width, h = sharpCv.height;
    sharpCtx.drawImage(this.video, (this.vw - w) >> 1, (this.vh - h) >> 1, w, h, 0, 0, w, h);
    const d = sharpCtx.getImageData(0, 0, w, h).data, W4 = w * 4;
    let sum = 0;
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1, p = (y * w + 1) * 4; x < w - 1; x++, p += 4) {
        // green channel as a cheap luma proxy
        const L = 4 * d[p + 1] - d[p - 3] - d[p + 5] - d[p + 1 - W4] - d[p + 1 + W4];
        sum += L * L;
      }
    }
    return sum / ((w - 2) * (h - 2));
  }

  sample(t) {
    const video = this.video;
    if (!video.videoWidth) return;
    if (video.videoWidth !== this.vw || video.videoHeight !== this.vh) this.setup();  // first frame / rotation

    const dt = t - this.lastT;
    const inst = 1000 / Math.max(dt, 1);
    this.fps = this.fps ? this.fps * 0.9 + inst * 0.1 : inst;
    this.lastT = t;

    const contrast = this.grayFrame(this.cur);
    let v;
    if (!this.hasPrev || dt > 250) {
      v = this.ema;                                      // no usable previous frame
      this.epoch++;
    } else if (contrast < 1.5) {
      v = 0; this.dx = this.dy = this.rel = 0;           // featureless view, nothing to measure
    } else {
      const m = this.estimateShift();
      this.dx = m.dx; this.dy = m.dy; this.rel = m.res / contrast;
      const lost = m.atEdge || this.rel > C.relResMax;
      v = lost ? C.bigMotion : Math.hypot(m.dx, m.dy) * 100 / dt;
      if (lost) this.epoch++;
      else {
        // content moved by (dx, dy) grid px; tiny values are sensor noise (dead band)
        const k = this.vw / this.w;
        if (Math.abs(m.dx) > C.trackDeadband) this.trackX += m.dx * k;
        if (Math.abs(m.dy) > C.trackDeadband) this.trackY += m.dy * k;
      }
    }
    [this.prev, this.cur] = [this.cur, this.prev];
    this.hasPrev = true;
    this.v = v;
    this.ema += C.emaA * (v - this.ema);

    // hysteresis
    if (this.ema < C.steadyBelow) {
      if (!this.lowSince) this.lowSince = t;
      if (this.state !== 'steady' && t - this.lowSince >= C.settleMs) this.state = 'steady';
    } else {
      this.lowSince = 0;
      if (this.ema > C.movingAbove && this.state === 'steady') this.state = 'moving';
    }
    if (this.state === 'steady') this.movingSince = 0;
    else if (!this.movingSince) this.movingSince = t;

    // sharpest-frame collection
    const col = this.collector;
    if (col) {
      if (col.shot && col.shot.epoch !== this.epoch) Object.assign(col, { best: -1, n: 0, t0: 0, shot: null }); // lost track mid-window
      if (this.state === 'steady') {
        const sh = this.sharpness();
        this.sharp = sh;
        if (!col.t0) col.t0 = t;
        col.n++;
        if (sh > col.best) {
          col.best = sh;
          this.frameCtx.drawImage(video, 0, 0, this.frame.width, this.frame.height);
          col.shot = { canvas: this.frame, trackX: this.trackX, trackY: this.trackY, epoch: this.epoch };
        }
        if (t - col.t0 >= C.windowMs && col.n >= C.minFrames && col.shot?.epoch === this.epoch) {
          this.collector = null;
          col.resolve(col.shot);
        }
      } else if (col.n) {
        Object.assign(col, { best: -1, n: 0, t0: 0, shot: null });   // shaken during the window: start over
      }
    }

    const steady = this.state === 'steady';
    this.onUpdate({
      steady,
      steadiness: steady ? 1 : 0.85 * clamp01(1 - (this.ema - C.steadyBelow) / (C.movingAbove * 1.5)),
      movingFor: this.movingSince ? t - this.movingSince : 0,
      motion: this.v, avg: this.ema, dx: this.dx, dy: this.dy, rel: this.rel,
      sharp: this.sharp, best: col ? col.best : -1, frames: col ? col.n : 0,
      fps: this.fps, width: this.vw, height: this.vh, epoch: this.epoch,
    });
  }
}

const clamp01 = x => (x < 0 ? 0 : x > 1 ? 1 : x);
