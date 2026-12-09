import { STABILIZER as C } from './config.js?v=0.5.1';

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
 *  4. Anchor tracking – for the live marks: every live frame is registered directly against the
 *     frame the marks were read from (no accumulated drift). If the match is lost, a wide search
 *     re-acquires the page as soon as it is back in view.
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
    this.shotId = 0;
    this.collector = null;
    this.anchor = null;
    this.reset();
  }

  reset() {
    this.vw = 0; this.vh = 0;
    this.hasPrev = false;
    this.lastT = 0;
    this.samples = 0;
    this.ema = C.movingAbove;
    this.state = 'moving';
    this.lowSince = 0;
    this.movingSince = 0;
    this.v = 0; this.dx = 0; this.dy = 0; this.rel = 0; this.sharp = 0; this.fps = 0;
    this.anchor = null;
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
    this.anchor = null;
  }

  /**
   * Resolves with the sharpest steady frame, or null if cancelled.
   * @returns {Promise<Shot | null>}
   *
   * @typedef {object} Shot
   * @property {number} id
   * @property {HTMLCanvasElement} canvas  full-resolution frame (reused – read it before the next capture)
   * @property {Float32Array} gray         small grayscale copy, used as tracking anchor
   * @property {{id: number, x: number, y: number} | null} link  offset to the anchor active at capture (video px)
   */
  captureSharpest() {
    this.cancelCapture();
    return new Promise(resolve => { this.collector = { resolve, best: -1, n: 0, t0: 0, shot: null }; });
  }

  cancelCapture() {
    if (this.collector) { const c = this.collector; this.collector = null; c.resolve(null); }
  }

  /** Marks drawn from this shot are positioned relative to it from now on. */
  setAnchor(shot) {
    this.anchor = shot && shot.w === this.w && shot.h === this.h
      ? { id: shot.id, gray: shot.gray, contrast: shot.contrast, px: 0, py: 0, ok: false, wide: true }
      : null;
  }

  /** Where the anchor frame's content is now, relative to its original position (video px), or null. */
  anchorOffset() {
    const a = this.anchor;
    if (!a || !a.ok || !this.vw) return null;
    const k = this.vw / this.w;
    return { id: a.id, x: a.px * k, y: a.py * k };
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
    this.anchor = null;                                // new geometry: old positions are meaningless

    // Sharpness probe: native-resolution centre crop (1:1 pixels, so blur is measured honestly).
    this.sharpCv.width = Math.min(portrait ? 240 : 320, this.vw);
    this.sharpCv.height = Math.min(portrait ? 320 : 240, this.vh);

    const scale = Math.min(1, C.maxSide / Math.max(this.vw, this.vh));
    this.frame.width = Math.round(this.vw * scale);   // resizing clears the canvas …
    this.frame.height = Math.round(this.vh * scale);
    if (this.collector) Object.assign(this.collector, { best: -1, n: 0, t0: 0, shot: null }); // … so restart the window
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

  // ---------- anchor tracking ----------

  /** Mean absolute difference of A shifted by (dx, dy) against B over the overlap. */
  sadAt(A, B, dx, dy) {
    const { w, h } = this;
    const x0 = Math.max(0, -dx), x1 = Math.min(w, w - dx), y0 = Math.max(0, -dy), y1 = Math.min(h, h - dy);
    const n = (x1 - x0) * (y1 - y0);
    if (x1 <= x0 || y1 <= y0 || n < w * h * C.trackMinOverlap) return Infinity;
    let s = 0;
    for (let y = y0; y < y1; y++) {
      const ra = y * w, rb = (y + dy) * w + dx;
      for (let x = x0; x < x1; x++) s += Math.abs(A[ra + x] - B[rb + x]);
    }
    return s / n;
  }

  search(A, B, cx, cy, R, step) {
    let best = Infinity, bx = cx, by = cy;
    for (let dy = cy - R; dy <= cy + R; dy += step) {
      for (let dx = cx - R; dx <= cx + R; dx += step) {
        const s = this.sadAt(A, B, dx, dy);
        if (s < best) { best = s; bx = dx; by = dy; }
      }
    }
    return { x: bx, y: by, cost: best };
  }

  trackAnchor(cur) {
    const a = this.anchor;
    if (!a) return;
    let r = null;
    if (!a.wide) r = this.search(a.gray, cur, Math.round(a.px), Math.round(a.py), 2, 1);   // near last position
    const good = m => m && m.cost / a.contrast <= C.trackResMax;
    // lost → wide re-acquire: immediately when the track was just lost, then every 3rd sample
    if (!good(r) && (a.wide || a.ok || this.samples % 3 === 0)) {
      const coarse = this.search(a.gray, cur, 0, 0, C.trackWideR, 2);
      r = this.search(a.gray, cur, coarse.x, coarse.y, 1, 1);
    }
    a.wide = false;
    if (!good(r)) { a.ok = false; return; }
    // parabolic sub-pixel refinement
    const c0 = r.cost;
    const cx1 = this.sadAt(a.gray, cur, r.x - 1, r.y), cx2 = this.sadAt(a.gray, cur, r.x + 1, r.y);
    const cy1 = this.sadAt(a.gray, cur, r.x, r.y - 1), cy2 = this.sadAt(a.gray, cur, r.x, r.y + 1);
    let fx = r.x, fy = r.y;
    const dX = cx1 - 2 * c0 + cx2, dY = cy1 - 2 * c0 + cy2;
    if (Number.isFinite(dX) && dX > 1e-6) fx += Math.max(-0.5, Math.min(0.5, 0.5 * (cx1 - cx2) / dX));
    if (Number.isFinite(dY) && dY > 1e-6) fy += Math.max(-0.5, Math.min(0.5, 0.5 * (cy1 - cy2) / dY));
    // light smoothing against sub-pixel jitter
    if (a.ok && Math.hypot(fx - a.px, fy - a.py) < 1) { a.px += (fx - a.px) * 0.8; a.py += (fy - a.py) * 0.8; }
    else { a.px = fx; a.py = fy; }
    a.ok = true;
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
    this.samples++;

    const dt = t - this.lastT;
    const inst = 1000 / Math.max(dt, 1);
    this.fps = this.fps ? this.fps * 0.9 + inst * 0.1 : inst;
    this.lastT = t;

    const contrast = this.grayFrame(this.cur);
    let v;
    if (!this.hasPrev || dt > 250) {
      v = this.ema;                                      // no usable previous frame
    } else if (contrast < 1.5) {
      v = 0; this.dx = this.dy = this.rel = 0;           // featureless view, nothing to measure
    } else {
      const m = this.estimateShift();
      this.dx = m.dx; this.dy = m.dy; this.rel = m.res / contrast;
      v = (m.atEdge || this.rel > C.relResMax) ? C.bigMotion : Math.hypot(m.dx, m.dy) * 100 / dt;
    }
    if (contrast >= 1.5) this.trackAnchor(this.cur);
    else if (this.anchor) this.anchor.ok = false;

    const gray = this.cur;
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
      if (this.state === 'steady') {
        const sh = this.sharpness();
        this.sharp = sh;
        if (!col.t0) col.t0 = t;
        col.n++;
        if (sh > col.best && contrast >= 1.5) {
          col.best = sh;
          this.frameCtx.drawImage(video, 0, 0, this.frame.width, this.frame.height);
          const link = this.anchorOffset();
          col.shot = { id: ++this.shotId, canvas: this.frame, gray: gray.slice(), w: this.w, h: this.h, contrast, link };
        }
        if (t - col.t0 >= C.windowMs && col.n >= C.minFrames && col.shot) {
          this.collector = null;
          col.resolve(col.shot);
        }
      } else if (col.n) {
        Object.assign(col, { best: -1, n: 0, t0: 0, shot: null });   // shaken during the window: start over
      }
    }

    const steady = this.state === 'steady';
    const a = this.anchor;
    this.onUpdate({
      steady,
      steadiness: steady ? 1 : 0.85 * clamp01(1 - (this.ema - C.steadyBelow) / (C.movingAbove * 1.5)),
      movingFor: this.movingSince ? t - this.movingSince : 0,
      motion: this.v, avg: this.ema, dx: this.dx, dy: this.dy, rel: this.rel,
      sharp: this.sharp, best: col ? col.best : -1, frames: col ? col.n : 0,
      fps: this.fps, width: this.vw, height: this.vh,
      track: a ? (a.ok ? `${a.px.toFixed(1)},${a.py.toFixed(1)}` : 'lost') : 'none',
    });
  }
}

const clamp01 = x => (x < 0 ? 0 : x > 1 ? 1 : x);
