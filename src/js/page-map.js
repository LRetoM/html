import { MAP, TEXT } from './config.js?v=0.6.0';
import { normalize, similarity } from './scan-document.js?v=0.6.0';

/**
 * Page map – what has been read on the current page, in page coordinates.
 *
 * Every OCR pass adds its lines (green = read for sure, yellow = unsure, faint = cut off at the edge).
 * Rules:
 *  - A line that was green once stays green (never downgraded) – the green count can only grow.
 *  - Positions are page coordinates: video position minus camera path minus `offset`. The camera
 *    engine follows the path frame by frame; after each reading the map is re-aligned by matching
 *    its text with the new lines (removes drift, and re-finds the page after the track was lost).
 *  - A yellow mark that is not found again while its place is in view disappears (misdetection).
 *
 * The map is reset when a new page starts; its coordinate frame is kept as long as it is valid,
 * so line positions also give the reading order inside a page.
 */

const RANK = { cut: 0, unsure: 1, good: 2 };

const center = b => ({ x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2 });
const area = b => Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0);
/** Overlap relative to the smaller box; requires real vertical overlap (different lines never match). */
function overlap(a, b) {
  const w = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const h = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  if (w <= 0 || h <= 0) return 0;
  const minH = Math.min(a.y1 - a.y0, b.y1 - b.y0);
  if (h < minH * 0.5) return 0;
  return (w * h) / Math.max(1, Math.min(area(a), area(b)));
}
const median = arr => { const s = [...arr].sort((p, q) => p - q); return s[s.length >> 1]; };

export class PageMap {
  constructor() {
    this.frameId = 0;
    this.offset = { x: 0, y: 0 };
    this.engineEpoch = null;      // camera-engine epoch the offset is valid for
    this.reset(null, false);
  }

  /** @param {boolean} keepFrame keep the coordinate frame (new page, same camera track) */
  reset(page, keepFrame = true) {
    this.page = page;
    this.entries = [];
    if (!keepFrame || this.engineEpoch === null) this.newFrame(null);
  }

  newFrame(epoch) {
    this.frameId++;
    this.offset = { x: 0, y: 0 };
    this.engineEpoch = epoch;
  }

  /**
   * Gives every line of a shot its page position (`line.world`) and an order key.
   * Aligns by text with the existing map. Returns false if the map cannot be aligned (track lost and
   * no common text) – the caller then starts a fresh map for this view.
   */
  project(lines, shot) {
    const same = this.engineEpoch === shot.epoch;
    if (this.engineEpoch === null || (!same && !this.entries.length)) this.newFrame(shot.epoch);
    const off = this.engineEpoch === shot.epoch ? this.offset : { x: 0, y: 0 };
    for (const l of lines) {
      const v = shot.toVideo(l.bbox);
      l.world = { x0: v.x0 - shot.P.x - off.x, y0: v.y0 - shot.P.y - off.y, x1: v.x1 - shot.P.x - off.x, y1: v.y1 - shot.P.y - off.y };
      l.key ??= normalize(l.text);
    }

    let aligned = this.engineEpoch === shot.epoch;
    if (this.entries.length) {
      // text-based alignment: same line text in map and shot → offset between them
      const deltas = [];
      for (const l of lines) {
        if (!l.valid || l.key.length < MAP.alignMinLen) continue;
        let best = null, bestSim = TEXT.similarity;
        for (const e of this.entries) {
          if (!e.key) continue;
          const s = similarity(l.key, e.key);
          if (s >= bestSim) { bestSim = s; best = e; }
        }
        if (best) {
          const a = center(best.box), b = center(l.world);
          deltas.push({ x: a.x - b.x, y: a.y - b.y, h: l.world.y1 - l.world.y0 });
        }
      }
      if (deltas.length) {
        const mx = median(deltas.map(d => d.x)), my = median(deltas.map(d => d.y));
        const tol = Math.max(8, median(deltas.map(d => d.h)) * 0.7);
        const inl = deltas.filter(d => Math.abs(d.x - mx) <= tol && Math.abs(d.y - my) <= tol);
        if (inl.length >= (aligned ? 1 : 2)) {
          const c = { x: inl.reduce((s, d) => s + d.x, 0) / inl.length, y: inl.reduce((s, d) => s + d.y, 0) / inl.length };
          for (const l of lines) { l.world.x0 += c.x; l.world.x1 += c.x; l.world.y0 += c.y; l.world.y1 += c.y; }
          this.offset = { x: off.x - c.x, y: off.y - c.y };
          this.engineEpoch = shot.epoch;
          aligned = true;
        }
      }
    }
    if (!aligned) return false;
    for (const l of lines) {
      l.order = (l.col || 0) * 1e7 + (l.world.y0 + l.world.y1) / 2;
      l.orderEpoch = this.frameId;
    }
    return true;
  }

  /**
   * Places a background photo on the page by its text: lines matching map lines give a robust
   * scale + offset fit (photo px → page coordinates). Returns null if fewer than 3 lines agree –
   * then the photo is not used at all (it never reaches the text).
   * @returns {{s: number, tx: number, ty: number, inliers: number} | null}
   */
  fitPhoto(lines) {
    if (this.engineEpoch === null || !this.entries.length) return null;
    const pairs = [];
    for (const l of lines) {
      if (!l.valid) continue;
      l.key ??= normalize(l.text);
      if (l.key.length < MAP.alignMinLen) continue;
      let best = null, bestSim = 0.85;
      for (const e of this.entries) {
        if (!e.key) continue;
        const sim = similarity(l.key, e.key);
        if (sim >= bestSim) { bestSim = sim; best = e; }
      }
      if (best) pairs.push({ p: center(l.bbox), w: center(best.box), h: best.box.y1 - best.box.y0 });
    }
    if (pairs.length < 3) return null;
    // scale from distances between well separated pairs (robust median), then offset by median
    const ss = [];
    for (let i = 0; i < pairs.length; i++)
      for (let j = i + 1; j < pairs.length; j++) {
        const dp = Math.hypot(pairs[i].p.x - pairs[j].p.x, pairs[i].p.y - pairs[j].p.y);
        if (dp > 40) ss.push(Math.hypot(pairs[i].w.x - pairs[j].w.x, pairs[i].w.y - pairs[j].w.y) / dp);
      }
    if (!ss.length) return null;
    const s = median(ss);
    const tx = median(pairs.map(q => q.w.x - s * q.p.x)), ty = median(pairs.map(q => q.w.y - s * q.p.y));
    const tol = Math.max(8, median(pairs.map(q => q.h)) * 0.6);
    const inl = pairs.filter(q => Math.hypot(s * q.p.x + tx - q.w.x, s * q.p.y + ty - q.w.y) <= tol);
    if (inl.length < 3) return null;
    // least-squares refinement on the inliers (common scale, separate offsets)
    const n = inl.length;
    const mpx = inl.reduce((a, q) => a + q.p.x, 0) / n, mpy = inl.reduce((a, q) => a + q.p.y, 0) / n;
    const mwx = inl.reduce((a, q) => a + q.w.x, 0) / n, mwy = inl.reduce((a, q) => a + q.w.y, 0) / n;
    let num = 0, den = 0;
    for (const q of inl) { num += (q.p.x - mpx) * (q.w.x - mwx) + (q.p.y - mpy) * (q.w.y - mwy); den += (q.p.x - mpx) ** 2 + (q.p.y - mpy) ** 2; }
    const s2 = den > 0 ? num / den : s;
    return { s: s2, tx: mwx - s2 * mpx, ty: mwy - s2 * mpy, inliers: n };
  }

  /**
   * Gives photo lines their page positions and keeps only those inside the visible view
   * (the photo usually sees more than the preview).
   */
  placePhoto(lines, fit, shot, video) {
    const fov = this.fov(shot, video);
    const kept = [];
    for (const l of lines) {
      const b = l.bbox;
      l.world = { x0: fit.s * b.x0 + fit.tx, y0: fit.s * b.y0 + fit.ty, x1: fit.s * b.x1 + fit.tx, y1: fit.s * b.y1 + fit.ty };
      l.key ??= normalize(l.text);
      const c = center(l.world);
      if (!fov || c.x < fov.x0 || c.x > fov.x1 || c.y < fov.y0 || c.y > fov.y1) continue;
      // a line reaching beyond the visible view is not fully in view for the user
      const outV = l.world.y0 < fov.y0 || l.world.y1 > fov.y1, outH = l.world.x0 < fov.x0 || l.world.x1 > fov.x1;
      if (outV || outH) { l.cut = true; l.cutV = outV; l.valid = false; }
      l.order = (l.col || 0) * 1e7 + c.y;
      l.orderEpoch = this.frameId;
      kept.push(l);
    }
    return kept;
  }

  /** Visible camera frame in page coordinates for a shot (null if the coordinate frame differs). */
  fov(shot, video) {
    if (shot.epoch !== this.engineEpoch) return null;
    return {
      x0: -shot.P.x - this.offset.x, y0: -shot.P.y - this.offset.y,
      x1: video.w - shot.P.x - this.offset.x, y1: video.h - shot.P.y - this.offset.y,
    };
  }

  /**
   * Adds a shot's lines with their states. Green is sticky.
   * @param {object[]} lines  projected lines (see project)
   * @param {('good'|'unsure'|'cut')[]} states
   * @param {object} shot
   * @param {{w: number, h: number}} video
   */
  merge(lines, states, shot, video) {
    const matched = new Set();
    lines.forEach((l, i) => {
      const st = states[i] || 'unsure';
      const box = l.world;
      let best = null, score = 0;
      for (const e of this.entries) {
        let s = overlap(e.box, box);
        if (s < MAP.overlap && l.key && e.key && similarity(l.key, e.key) >= TEXT.similarity) {
          const a = center(e.box), b = center(box), h = box.y1 - box.y0;
          if (Math.abs(a.y - b.y) < h * 1.5 && Math.abs(a.x - b.x) < (box.x1 - box.x0)) s = Math.max(s, MAP.overlap);
        }
        if (s > score) { score = s; best = e; }
      }
      if (best && score >= MAP.overlap) {
        matched.add(best);
        best.missed = 0;
        if (RANK[st] > RANK[best.state]) {                  // upgrade: take the better reading
          best.state = st; best.box = { ...box }; best.key = l.key; best.cutV = st === 'cut' && !!l.cutV;
        } else if (st === best.state) {                     // same quality: smooth the position
          for (const k of ['x0', 'y0', 'x1', 'y1']) best.box[k] = (best.box[k] + box[k]) / 2;
          if (st === 'cut') best.cutV = best.cutV || !!l.cutV;
        }
      } else {
        const e = { box: { ...box }, key: l.key, state: st, cutV: st === 'cut' && !!l.cutV, missed: 0 };
        this.entries.push(e);
        matched.add(e);
      }
    });

    // misdetections: an unsure/cut mark whose place was in view but nothing was read there
    const fov = this.fov(shot, video);
    if (!fov) return;
    this.entries = this.entries.filter(e => {
      if (matched.has(e) || e.state === 'good') return true;
      const inView = e.box.x0 >= fov.x0 && e.box.x1 <= fov.x1 && e.box.y0 >= fov.y0 && e.box.y1 <= fov.y1;
      if (inView) e.missed++;
      return e.missed < MAP.missedDrop;
    });
  }

  /** @returns {{good: number, unsure: number, cutOff: number}} */
  progress() {
    let good = 0, unsure = 0, cutOff = 0;
    const greens = this.entries.filter(e => e.state === 'good');
    for (const e of this.entries) {
      if (e.state === 'good') good++;
      else if (e.state === 'unsure') unsure++;
      else if (e.cutV && !greens.some(g => overlap(g.box, e.box) > 0.3)) cutOff++;   // page continues beyond the image
    }
    return { good, unsure, cutOff };
  }

  /**
   * Draws the marks for the current frame.
   * @param {CanvasRenderingContext2D} ctx
   * @param {(box: object, offset: object, epoch: number) => object|null} toScreen  from the camera engine
   */
  draw(ctx, toScreen) {
    if (!this.entries.length || this.engineEpoch === null) return;
    for (const e of this.entries) {
      const r = toScreen(e.box, this.offset, this.engineEpoch);
      if (!r) return;                                       // track lost – hidden until re-aligned
      const st = STYLE[e.state];
      const x = r.x0 - 3, y = r.y0 - 2, w = r.x1 - r.x0 + 6, h = r.y1 - r.y0 + 4;
      ctx.fillStyle = st.fill;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x, y, w, h, Math.min(6, h / 2)); else ctx.rect(x, y, w, h);
      ctx.fill();
      ctx.fillStyle = st.line;
      ctx.fillRect(x + 2, y + h - 2.5, w - 4, 2.5);
    }
  }
}

const STYLE = {
  good:   { fill: 'rgba(52, 211, 153, .30)', line: 'rgba(52, 211, 153, 1)' },
  unsure: { fill: 'rgba(251, 191, 36, .38)', line: 'rgba(251, 191, 36, 1)' },
  cut:    { fill: 'rgba(255, 255, 255, .12)', line: 'rgba(255, 255, 255, .45)' },
};
