import { ENGINE as C, PHOTO } from './config.js?v=0.7.1';

/**
 * Camera engine – runs on every video frame:
 *
 *  1. Registration: the frame is aligned to the previous one (coarse-to-fine on two small grayscale
 *     grids + sub-pixel fit). This gives the camera path P – how far the image content has moved.
 *  2. Digital stabilization (EIS): the preview is drawn on a canvas with a small crop margin and
 *     shifted against the high-frequency part of P, like the video stabilizer of a phone.
 *     Deliberate pans still come through (smoothed path), hand jitter does not.
 *  3. Background capture: frames that move slowly enough are scored for sharpness (measured where
 *     the next unread line is) and the best ones of the last moment are kept at full resolution.
 *     A reading never waits for "steady".
 *  4. Overlay: the progress tint is drawn into the same canvas in the same step, with the same path
 *     value – it cannot lag behind the image.
 *
 * Background photos (ImageCapture) are placed on the page by their recognized text (PageMap.fitPhoto).
 */

export class CameraEngine {
  /**
   * @param {HTMLVideoElement} video
   * @param {HTMLCanvasElement} view   the visible, stabilized preview
   * @param {{onStats?: (s: object) => void, drawOverlay?: (ctx: CanvasRenderingContext2D, map: (b: object) => object|null) => void}} hooks
   */
  constructor(video, view, hooks = {}) {
    this.video = video;
    this.view = view;
    this.viewCtx = view.getContext('2d', { alpha: false });
    this.hooks = hooks;

    const ctx = cv => {
      const c = cv.getContext('2d', { willReadFrequently: true });
      c.imageSmoothingQuality = 'high';               // proper downscaling (less aliasing → steadier registration)
      return c;
    };
    this.ssCv = document.createElement('canvas'); this.ssCtx = ctx(this.ssCv);   // 4× supersampled grid source
    this.sharpCv = document.createElement('canvas'); this.sharpCtx = ctx(this.sharpCv);
    this.slots = [document.createElement('canvas'), document.createElement('canvas')];
    this.slotCtx = this.slots.map(c => c.getContext('2d'));
    this.ocrCv = document.createElement('canvas'); this.ocrCtx = ctx(this.ocrCv);

    this.gen = 0;
    this.epoch = 0;
    this.capturing = true;
    this.waiter = null;
    new ResizeObserver(() => this.resizeView()).observe(view);
    this.resizeView();
    this.reset();
  }

  reset() {
    this.vw = 0; this.vh = 0;
    this.hasPrev = false;
    this.P = { x: 0, y: 0 };          // camera path: accumulated content motion (video px)
    this.S = { x: 0, y: 0 };          // smoothed path (what the preview follows)
    this.lastT = 0;
    this.speed = 0;
    this.lost = true;
    this.sharp = 0;
    this.recentMax = 0;
    this.slotMeta = [null, null];
    this.bucketStart = 0;
    this.cur = 0;                     // index of the slot being filled
    this.noFrameSince = performance.now();
    this.maxGap = 0;
    this.stats = {};
    this.lastUi = 0;
    this.epoch++;
  }

  start() {
    const gen = ++this.gen;
    const video = this.video;
    const useVFC = typeof video.requestVideoFrameCallback === 'function';
    let lastTime = -1;
    const tick = () => {
      if (gen !== this.gen) return;
      if (useVFC || video.currentTime !== lastTime) {
        lastTime = video.currentTime;
        try { this.frame(performance.now()); } catch (e) { console.warn('[camera]', e); }
      }
      useVFC ? video.requestVideoFrameCallback(tick) : requestAnimationFrame(tick);
    };
    this.reset();
    useVFC ? video.requestVideoFrameCallback(tick) : requestAnimationFrame(tick);
  }

  stop() {
    this.gen++;
    this.cancelShot();
  }

  /** While paused the preview keeps running, but no frames are collected. */
  setCapturing(on) {
    this.capturing = on;
    if (!on) { this.cancelShot(); this.slotMeta = [null, null]; }
  }

  resizeView() {
    const r = this.view.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.cssW = Math.max(1, r.width); this.cssH = Math.max(1, r.height);
    this.view.width = Math.round(this.cssW * dpr);
    this.view.height = Math.round(this.cssH * dpr);
    this.viewCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  // ---------- setup ----------

  setup() {
    const v = this.video;
    this.vw = v.videoWidth; this.vh = v.videoHeight;
    const dims = long => (this.vw >= this.vh
      ? [long, Math.max(8, Math.round(long * this.vh / this.vw))]
      : [Math.max(8, Math.round(long * this.vw / this.vh)), long]);
    [this.w1, this.h1] = dims(C.grid1);
    this.w0 = this.w1 >> 1; this.h0 = this.h1 >> 1;   // coarse = exact 2×2 average of fine
    this.wG = this.w1 * 2; this.hG = this.h1 * 2;     // tracking grid: words are visible here
    this.ssCv.width = this.wG * 2; this.ssCv.height = this.hG * 2;
    const n0 = this.w0 * this.h0, n1 = this.w1 * this.h1, nG = this.wG * this.hG;
    this.gG = [new Float32Array(nG), new Float32Array(nG)];
    this.rawG = new Float32Array(nG);
    this.scrG = [new Float32Array(nG), new Float32Array(nG)];
    this.intX = new Float64Array((this.wG + 1) * (this.hG + 1));
    this.intY = new Float64Array((this.wG + 1) * (this.hG + 1));
    this.g0 = [new Float32Array(n0), new Float32Array(n0)];
    this.g1 = [new Float32Array(n1), new Float32Array(n1)];
    this.raw0 = new Float32Array(n0); this.raw1 = new Float32Array(n1);
    this.tmp = new Float32Array(n1);
    this.vel = { x: 0, y: 0 };                        // last motion (tracking-grid px) – search prediction
    this.key = null;                                  // reference frame for tracking
    this.gi = 0;
    this.hasPrev = false;

    this.sharpCv.width = Math.min(320, this.vw);
    this.sharpCv.height = Math.min(240, this.vh);
    const s = Math.min(1, C.maxSide / Math.max(this.vw, this.vh));
    this.fw = Math.round(this.vw * s); this.fh = Math.round(this.vh * s);
    for (const c of this.slots) { c.width = this.fw; c.height = this.fh; }
    this.slotMeta = [null, null];
    this.P = { x: 0, y: 0 }; this.S = { x: 0, y: 0 };
    this.epoch++;                                     // new geometry: old positions are meaningless
  }

  // ---------- image helpers ----------

  /**
   * Source region → w×h luma by true area averaging (drawn at 4× size, then 4×4 blocks averaged).
   * Plain downscaling aliases the regular pattern of text lines into moiré, which makes motion
   * estimates jump between lines; averaging turns lines into smooth page structure instead.
   */
  areaGray(ctx, cv, src, sx, sy, sw, sh, w, h, raw, ss = SS) {
    if (cv.width !== w * ss || cv.height !== h * ss) { cv.width = w * ss; cv.height = h * ss; }
    ctx.drawImage(src, sx, sy, sw, sh, 0, 0, w * ss, h * ss);
    const d = ctx.getImageData(0, 0, w * ss, h * ss).data, W = w * ss;
    raw.fill(0, 0, w * h);
    for (let y = 0; y < h * ss; y++) {
      const ry = (y / ss | 0) * w, row = y * W * 4;
      for (let x = 0, p = row; x < W; x++, p += 4) raw[ry + (x / ss | 0)] += d[p] * 77 + d[p + 1] * 150 + d[p + 2] * 29;
    }
    const k = 1 / (256 * ss * ss);
    for (let i = 0; i < w * h; i++) raw[i] *= k;
  }

  /** 2×2 average (fine raw → coarse raw). */
  static half(src, w, h, dst) {
    const w2 = w >> 1, h2 = h >> 1;
    for (let y = 0; y < h2; y++)
      for (let x = 0; x < w2; x++) {
        const i = 2 * y * w + 2 * x;
        dst[y * w2 + x] = (src[i] + src[i + 1] + src[i + w] + src[i + w + 1]) / 4;
      }
  }

  /** Light 3×3 blur + mean removal. Returns mean |value| (contrast). */
  finish(raw, w, h, dst, tmp) {
    for (let y = 0; y < h; y++) {
      const r = y * w;
      for (let x = 0; x < w; x++) {
        const l = x > 0 ? x - 1 : x, rr = x < w - 1 ? x + 1 : x;
        tmp[r + x] = (raw[r + l] + raw[r + x] + raw[r + rr]) / 3;
      }
    }
    let mean = 0;
    for (let y = 0; y < h; y++) {
      const u = (y > 0 ? y - 1 : y) * w, c = y * w, dn = (y < h - 1 ? y + 1 : y) * w;
      for (let x = 0; x < w; x++) { const v = (tmp[u + x] + tmp[c + x] + tmp[dn + x]) / 3; dst[c + x] = v; mean += v; }
    }
    mean /= w * h;
    let contrast = 0;
    for (let i = 0; i < w * h; i++) { dst[i] -= mean; contrast += Math.abs(dst[i]); }
    return contrast / (w * h);
  }


  /** Mean |A(x,y) − B(x+dx, y+dy)| over the overlap of two w×h arrays. */
  static sad(A, B, w, h, dx, dy, minOverlap = 0.5) {
    const x0 = Math.max(0, -dx), x1 = Math.min(w, w - dx), y0 = Math.max(0, -dy), y1 = Math.min(h, h - dy);
    const n = (x1 - x0) * (y1 - y0);
    if (x1 <= x0 || y1 <= y0 || n < w * h * minOverlap) return Infinity;
    let s = 0;
    for (let y = y0; y < y1; y++) {
      const ra = y * w, rb = (y + dy) * w + dx;
      for (let x = x0; x < x1; x++) s += Math.abs(A[ra + x] - B[rb + x]);
    }
    return s / n;
  }

  /** Best shift of B against A in a (2R+1)² window around (cx, cy), with parabolic sub-pixel fit. */
  static search(A, B, w, h, cx, cy, R) {
    let best = Infinity, bx = cx, by = cy;
    for (let dy = cy - R; dy <= cy + R; dy++)
      for (let dx = cx - R; dx <= cx + R; dx++) {
        const s = CameraEngine.sad(A, B, w, h, dx, dy);
        if (s < best) { best = s; bx = dx; by = dy; }
      }
    const atEdge = Math.abs(bx - cx) === R || Math.abs(by - cy) === R;
    let fx = bx, fy = by;
    if (Number.isFinite(best) && !atEdge) {
      const f = (x, y) => CameraEngine.sad(A, B, w, h, x, y);
      const l = f(bx - 1, by), r = f(bx + 1, by), u = f(bx, by - 1), d = f(bx, by + 1);
      const dX = l - 2 * best + r, dY = u - 2 * best + d;
      if (dX > 1e-6) fx += clamp(0.5 * (l - r) / dX, -0.5, 0.5);
      if (dY > 1e-6) fy += clamp(0.5 * (u - d) / dY, -0.5, 0.5);
    }
    return { x: fx, y: fy, ix: bx, iy: by, cost: best, atEdge };
  }

  /**
   * Where sharpness matters: the next line to read (page y + map offset), or the image centre.
   * @param {{y: number, offset: {x,y}, epoch: number} | null} focus
   */
  setFocus(focus) { this.focus = focus; }

  sharpness() {
    const { sharpCv, sharpCtx } = this, w = sharpCv.width, h = sharpCv.height;
    const f = this.focus;
    const cy = f && f.epoch === this.epoch ? f.y + this.P.y + f.offset.y : this.vh / 2;
    const y0 = clamp(Math.round(cy - h / 2), 0, this.vh - h);
    sharpCtx.drawImage(this.video, (this.vw - w) >> 1, y0, w, h, 0, 0, w, h);
    const d = sharpCtx.getImageData(0, 0, w, h).data, W4 = w * 4;
    let sum = 0;
    for (let y = 1; y < h - 1; y++)
      for (let x = 1, p = (y * w + 1) * 4; x < w - 1; x++, p += 4) {
        const L = 4 * d[p + 1] - d[p - 3] - d[p + 5] - d[p + 1 - W4] - d[p + 1 + W4];
        sum += L * L;
      }
    return sum / ((w - 2) * (h - 2));
  }

  // ---------- feature tracking ----------

  /** Picks well-textured patches (structure in both directions) on frame A. */
  selectPatches(A) {
    const w = this.wG, h = this.hG, W1 = w + 1, IX = this.intX, IY = this.intY;
    for (let y = 0; y < h; y++) {
      let sx = 0, sy = 0;
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        sx += x + 1 < w ? Math.abs(A[i + 1] - A[i]) : 0;
        sy += y + 1 < h ? Math.abs(A[i + w] - A[i]) : 0;
        IX[(y + 1) * W1 + x + 1] = IX[y * W1 + x + 1] + sx;
        IY[(y + 1) * W1 + x + 1] = IY[y * W1 + x + 1] + sy;
      }
    }
    const S = C.patch, M = C.searchRWide + 1, step = Math.max(4, S >> 1);
    const box = (I, x, y) => I[(y + S) * W1 + x + S] - I[y * W1 + x + S] - I[(y + S) * W1 + x] + I[y * W1 + x];
    const cands = [];
    for (let y = M; y + S + M <= h; y += step)
      for (let x = M; x + S + M <= w; x += step) cands.push({ x, y, s: Math.min(box(IX, x, y), box(IY, x, y)) });
    cands.sort((p, q) => q.s - p.s);
    const out = [];
    for (const c of cands) {                                  // strongest first, spread out
      if (c.s <= 0) break;
      if (out.every(o => Math.abs(o.x - c.x) >= S || Math.abs(o.y - c.y) >= S)) out.push(c);
      if (out.length >= C.patches) break;
    }
    return out;
  }

  /**
   * Tracks patches of A into B around the predicted offset (px, py); robust median of the moves.
   * Sub-pixel by equiangular (V) fit – unbiased for absolute-difference costs, so slow motion is
   * not rounded away (parabolic fits "lock" to whole pixels and make the path drift).
   */
  trackPatches(A, B, patches, predX, predY, R) {
    const w = this.wG, h = this.hG, S = C.patch;
    if (patches.length < 4) return { ok: false };
    const px = Math.round(predX), py = Math.round(predY);
    const moves = [];
    const cost = (x0, y0, dx, dy) => {
      let s = 0;
      for (let y = 0; y < S; y++) {
        const ra = (y0 + y) * w + x0, rb = (y0 + y + dy) * w + x0 + dx;
        for (let x = 0; x < S; x++) s += Math.abs(A[ra + x] - B[rb + x]);
      }
      return s;
    };
    for (const p of patches) {
      let best = Infinity, bx = 0, by = 0;
      for (let dy = py - R; dy <= py + R; dy++) {
        if (p.y + dy < 0 || p.y + dy + S > h) continue;
        for (let dx = px - R; dx <= px + R; dx++) {
          if (p.x + dx < 0 || p.x + dx + S > w) continue;
          const c = cost(p.x, p.y, dx, dy);
          if (c < best) { best = c; bx = dx; by = dy; }
        }
      }
      if (!Number.isFinite(best) || Math.abs(bx - px) === R || Math.abs(by - py) === R) continue;
      const vfit = (l, c, r) => { const m = Math.max(l, r) - c; return m > 1e-6 ? clamp(0.5 * (l - r) / m, -0.5, 0.5) : 0; };
      const fx = bx + vfit(cost(p.x, p.y, bx - 1, by), best, cost(p.x, p.y, bx + 1, by));
      const fy = by + vfit(cost(p.x, p.y, bx, by - 1), best, cost(p.x, p.y, bx, by + 1));
      moves.push({ x: fx, y: fy, rel: best / Math.max(1, p.s) });
    }
    if (moves.length < 4) return { ok: false };
    const med = k => { const v = moves.map(m => m[k]).sort((a, b) => a - b); return v[v.length >> 1]; };
    const mx = med('x'), my = med('y');
    const inl = moves.filter(m => Math.abs(m.x - mx) <= 1.2 && Math.abs(m.y - my) <= 1.2);
    if (inl.length < Math.max(4, moves.length * 0.4)) return { ok: false, inliers: inl.length };
    return {
      ok: true, inliers: inl.length,
      x: inl.reduce((s, m) => s + m.x, 0) / inl.length,
      y: inl.reduce((s, m) => s + m.y, 0) / inl.length,
    };
  }

  // ---------- per frame ----------

  frame(t) {
    const v = this.video;
    if (!v.videoWidth) return;
    if (v.videoWidth !== this.vw || v.videoHeight !== this.vh) this.setup();
    // weaker phones: when the analysis gets expensive, analyse every 2nd frame (still draw every frame)
    this.frameNo = (this.frameNo || 0) + 1;
    if (this.costMs > C.frameBudgetMs && (this.frameNo & 1) && this.hasPrev && !this.waiter) {
      this.drawView();
      return;
    }
    const tStart = performance.now();

    const dt = this.lastT ? t - this.lastT : 33;
    this.lastT = t;
    this.maxGap = Math.max(this.maxGap, dt);

    // 1. registration (coarse → fine)
    const a = this.gi, b = 1 - a;
    this.areaGray(this.ssCtx, this.ssCv, v, 0, 0, this.vw, this.vh, this.wG, this.hG, this.rawG, 2);
    CameraEngine.half(this.rawG, this.wG, this.hG, this.raw1);
    CameraEngine.half(this.raw1, this.w1, this.h1, this.raw0);
    // tracking grid: two light blur passes (≈ Gaussian σ 1 cell) – letters merge into word shapes,
    // so sub-cell motion changes the match cost smoothly (sharp strokes would make it jumpy)
    this.finish(this.rawG, this.wG, this.hG, this.scrG[0], this.scrG[1]);
    this.finish(this.scrG[0], this.wG, this.hG, this.gG[b], this.scrG[1]);
    const c1 = this.finish(this.raw1, this.w1, this.h1, this.g1[b], this.tmp);
    const c0 = this.finish(this.raw0, this.w0, this.h0, this.g0[b], this.tmp);
    let d = { x: 0, y: 0 };
    let lost = false;
    if (!this.hasPrev || dt > 250 || c0 < 1.2) {
      lost = !this.hasPrev || dt > 250;
    } else {
      // Feature tracking: textured patches tracked one by one, combined by median. Whole-image
      // matching is ambiguous on text (lines repeat); single patches with words are not, and the
      // median outvotes the few that slip.
      // Keyframe tracking: the current frame is matched against a fixed reference frame, so errors
      // do not add up from frame to frame. A new reference is taken after larger moves.
      const k = this.vw / this.wG;
      const key = this.key;
      let m = { ok: false };
      if (key) {
        const pred = { x: key.off.x + this.vel.x, y: key.off.y + this.vel.y };
        m = this.trackPatches(key.g, this.gG[b], key.patches, pred.x, pred.y, C.searchR);
        if (!m.ok) m = this.trackPatches(key.g, this.gG[b], key.patches, pred.x, pred.y, C.searchRWide);
      }
      if (m.ok) {
        this.vel = { x: m.x - key.off.x, y: m.y - key.off.y };
        key.off = { x: m.x, y: m.y };
        this.inliers = m.inliers;
        const P = { x: key.P.x + m.x * k, y: key.P.y + m.y * k };
        d = { x: P.x - this.P.x, y: P.y - this.P.y };
      } else {
        // reference lost: fall back to the previous frame, then start a new reference
        const prevPatches = this.selectPatches(this.gG[a]);
        let f = this.trackPatches(this.gG[a], this.gG[b], prevPatches, this.vel.x, this.vel.y, C.searchR);
        if (!f.ok) f = this.trackPatches(this.gG[a], this.gG[b], prevPatches, this.vel.x, this.vel.y, C.searchRWide);
        if (!f.ok) lost = true;
        else { this.vel = { x: f.x, y: f.y }; d = { x: f.x * k, y: f.y * k }; this.key = null; }
      }
    }
    this.gi = b;
    this.hasPrev = true;
    if (lost) { this.epoch++; this.vel = { x: 0, y: 0 }; this.key = null; }
    this.lost = lost;
    this.P.x += d.x; this.P.y += d.y;
    // new reference frame when none exists or the view moved far from it
    const far = this.key && Math.hypot(this.key.off.x, this.key.off.y) > C.keyMaxMove * this.wG;
    if (c0 >= 1.2 && (!this.key || far)) {
      const patches = this.selectPatches(this.gG[b]);
      this.key = patches.length >= 4 ? { g: this.gG[b].slice(), patches, P: { ...this.P }, off: { x: 0, y: 0 } } : null;
    }
    this.speed = lost ? Infinity : Math.hypot(d.x, d.y) * 33.3 / Math.max(dt, 1);

    // 2. stabilized preview path
    const mx = C.eisMargin * this.vw, my = C.eisMargin * this.vh;
    if (lost) { this.S.x = this.P.x; this.S.y = this.P.y; }
    else {
      const k = 1 - Math.exp(-dt / (C.eisTau * 1000));
      this.S.x += (this.P.x - this.S.x) * k; this.S.y += (this.P.y - this.S.y) * k;
      this.S.x = this.P.x - clamp(this.P.x - this.S.x, -mx, mx);
      this.S.y = this.P.y - clamp(this.P.y - this.S.y, -my, my);
    }

    // 3. best-frame buffer
    if (this.capturing && !lost && c0 >= 1.2 && this.speed <= C.maxSpeed) {
      const sh = this.sharpness();
      this.sharp = sh;
      this.recentMax = Math.max(this.recentMax * 0.985, sh);
      if (t - this.bucketStart > C.bucketMs) {              // rotate buckets
        this.cur = 1 - this.cur;
        this.slotMeta[this.cur] = null;
        this.bucketStart = t;
      }
      const meta = this.slotMeta[this.cur];
      if (!meta || sh > meta.sharp) {
        this.slotCtx[this.cur].drawImage(v, 0, 0, this.fw, this.fh);
        this.slotMeta[this.cur] = { sharp: sh, t, P: { ...this.P }, epoch: this.epoch };
      }
      this.noFrameSince = t;
    } else if (this.speed > C.maxSpeed) {
      this.sharp = 0;
    }
    if (this.waiter) this.serveWaiter(t);

    // 4. draw preview + overlay
    this.drawView();
    const cost = performance.now() - tStart;
    this.costMs = this.costMs ? this.costMs * 0.9 + cost * 0.1 : cost;

    if (t - this.lastUi > 1000 / C.uiHz) {
      this.lastUi = t;
      this.hooks.onStats?.(this.snapshot(t));
    }
  }

  /** Current mapping video px → view css px, for the stabilized crop. */
  viewTransform() {
    const mx = C.eisMargin * this.vw, my = C.eisMargin * this.vh;
    const sx = mx + (this.P.x - this.S.x), sy = my + (this.P.y - this.S.y);
    const sw = this.vw - 2 * mx, sh = this.vh - 2 * my;
    const k = Math.min(this.cssW / sw, this.cssH / sh);
    const ox = (this.cssW - sw * k) / 2, oy = (this.cssH - sh * k) / 2;
    return { sx, sy, sw, sh, k, ox, oy };
  }

  drawView() {
    const ctx = this.viewCtx, T = this.viewTransform();
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, this.cssW, this.cssH);
    ctx.drawImage(this.video, T.sx, T.sy, T.sw, T.sh, T.ox, T.oy, T.sw * T.k, T.sh * T.k);
    const P = this.P, epoch = this.epoch;
    // page-map boxes are stored relative to the camera path → screen position for this very frame
    const map = (box, offset, boxEpoch) => {
      if (boxEpoch !== epoch) return null;
      const X = x => (x + P.x + offset.x - T.sx) * T.k + T.ox;
      const Y = y => (y + P.y + offset.y - T.sy) * T.k + T.oy;
      return { x0: X(box.x0), y0: Y(box.y0), x1: X(box.x1), y1: Y(box.y1) };
    };
    this.hooks.drawOverlay?.(ctx, map, this.cssW, this.cssH, performance.now());
  }

  snapshot(t) {
    const best = this.bestSlot(t, Infinity);
    return {
      width: this.vw, height: this.vh, speed: this.speed, lost: this.lost,
      quality: this.recentMax ? clamp((best?.meta.sharp || 0) / this.recentMax, 0, 1) : 0,
      steady: this.speed <= C.maxSpeed,
      waitingMs: t - this.noFrameSince,
      sharp: this.sharp, P: this.P, S: this.S, epoch: this.epoch, costMs: this.costMs || 0,
      tracked: this.inliers || 0,
    };
  }

  // ---------- background capture ----------

  bestSlot(t, maxAge = C.maxAgeMs) {
    let best = null;
    this.slotMeta.forEach((meta, i) => {
      if (meta && t - meta.t <= maxAge && (!best || meta.sharp > best.meta.sharp)) best = { i, meta };
    });
    return best;
  }

  /**
   * The sharpest recent frame, copied for OCR (never the live buffer).
   * Waits until a frame is good enough – at most `maxWaitMs` if any usable frame exists.
   * @returns {Promise<Shot|null>}
   *
   * @typedef {object} Shot
   * @property {HTMLCanvasElement} canvas
   * @property {'video'|'photo'} source
   * @property {{x:number,y:number}} P   camera path at the moment of the frame
   * @property {number} epoch             registration epoch of that moment
   * @property {(b: {x0,y0,x1,y1}) => {x0,y0,x1,y1}} toVideo  shot px → video px
   */
  takeShot() {
    this.cancelShot();
    return new Promise(resolve => { this.waiter = { resolve, since: performance.now() }; });
  }

  cancelShot() {
    if (this.waiter) { const w = this.waiter; this.waiter = null; w.resolve(null); }
  }

  serveWaiter(t) {
    const best = this.bestSlot(t);
    if (!best) return;
    const goodEnough = best.meta.sharp >= C.quality * this.recentMax;
    if (!goodEnough && t - this.waiter.since < C.maxWaitMs) return;
    const { i, meta } = best;
    this.ocrCv.width = this.fw; this.ocrCv.height = this.fh;
    this.ocrCtx.drawImage(this.slots[i], 0, 0);
    this.slotMeta[i] = null;                                  // use each frame once
    const k = this.vw / this.fw;
    const shot = {
      canvas: this.ocrCv, source: 'video', P: meta.P, epoch: meta.epoch,
      toVideo: b => ({ x0: b.x0 * k, y0: b.y0 * k, x1: b.x1 * k, y1: b.y1 * k }),
    };
    const w = this.waiter; this.waiter = null; w.resolve(shot);
  }

  // ---------- background photo ----------

  /**
   * Takes a full-resolution photo in the background and prepares it for OCR. Its geometry relative
   * to the live view is not guessed from pixels (text pages repeat too much for that) but found
   * afterwards from the recognized text – see PageMap.fitPhoto.
   * @param {import('./photo.js').PhotoCapture} photo
   * @returns {Promise<Shot|null>}
   */
  async takePhotoShot(photo) {
    this.maxGap = 0;
    const gen = this.gen;
    const P = { ...this.P }, epoch = this.epoch;
    const bitmap = await photo.take();
    if (this.maxGap > PHOTO.stallMs) photo.disable(`preview stalled ${Math.round(this.maxGap)} ms`);
    if (!bitmap || gen !== this.gen) { bitmap?.close?.(); return null; }
    let src = bitmap;
    if ((bitmap.width >= bitmap.height) !== (this.vw >= this.vh)) src = rotate90(bitmap, photo.rotation);
    const sc = Math.min(1, PHOTO.ocrMaxSide / Math.max(src.width, src.height));
    this.ocrCv.width = Math.round(src.width * sc); this.ocrCv.height = Math.round(src.height * sc);
    this.ocrCtx.drawImage(src, 0, 0, this.ocrCv.width, this.ocrCv.height);
    bitmap.close?.();
    return { canvas: this.ocrCv, source: 'photo', P, epoch, toVideo: null };
  }
}

// ---------- helpers ----------

const SS = 4;                                          // supersampling factor for area-averaged grids

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

function rotate90(bitmap, dir) {
  const c = document.createElement('canvas');
  c.width = bitmap.height; c.height = bitmap.width;
  const ctx = c.getContext('2d');
  if (dir > 0) { ctx.translate(c.width, 0); ctx.rotate(Math.PI / 2); }
  else { ctx.translate(0, c.height); ctx.rotate(-Math.PI / 2); }
  ctx.drawImage(bitmap, 0, 0);
  return c;
}

