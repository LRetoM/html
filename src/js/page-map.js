import { MAP, TEXT } from './config.js?v=0.7.0';
import { normalize, similarity } from './scan-document.js?v=0.7.0';

/**
 * Page map – what has been read on the current page, in page coordinates.
 *
 * Every OCR pass adds its lines (good = read for sure, unsure, cut = cut off at the image edge).
 * The page is read top-down: the "band" is the line down to which everything is done. It is shown
 * as a full-width tint over the camera image – no per-word boxes.
 * Rules:
 *  - A line that was good once stays good (never downgraded) – progress only grows.
 *  - An unsure line gets MAP.maxTries readings; then its best reading is accepted ("accepted",
 *    amber) and the band moves on, so one bad line can never block the page.
 *  - Positions are page coordinates: video position minus camera path minus `offset`. The camera
 *    engine follows the path frame by frame; after each reading the map is re-aligned by matching
 *    its text with the new lines (removes drift, and re-finds the page after the track was lost).
 *  - A yellow mark that is not found again while its place is in view disappears (misdetection).
 *
 * The map is reset when a new page starts; its coordinate frame is kept as long as it is valid,
 * so line positions also give the reading order inside a page.
 */

const RANK = { cut: 0, unsure: 1, accepted: 1.5, good: 2 };
const DONE = e => e.state === 'good' || e.state === 'accepted';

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
    this.gaps = [];               // places without readable text: { y0, y1, tries, accepted }
    this.lastFov = null;
    this.lastLayout = null;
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

  /**
   * Visible camera frame in page coordinates for a shot (null if the coordinate frame differs).
   * @param {{y0: number, y1: number}} [region]  only this band of the frame was read (video px)
   */
  fov(shot, video, region = null) {
    if (shot.epoch !== this.engineEpoch) return null;
    return {
      x0: -shot.P.x - this.offset.x, y0: (region ? region.y0 : 0) - shot.P.y - this.offset.y,
      x1: video.w - shot.P.x - this.offset.x, y1: (region ? region.y1 : video.h) - shot.P.y - this.offset.y,
    };
  }

  /** Page y → video y for a shot (null if the coordinate frame differs). */
  toVideoY(y, shot) {
    return shot.epoch === this.engineEpoch ? y + shot.P.y + this.offset.y : null;
  }

  /**
   * Adds a shot's lines with their states. Green is sticky.
   * @param {object[]} lines  projected lines (see project)
   * @param {('good'|'unsure'|'cut')[]} states
   * @param {object} shot
   * @param {{w: number, h: number}} video
   */
  merge(lines, states, shot, video, region = null) {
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
        } else if (st === best.state || (st === 'unsure' && best.state === 'accepted')) {
          for (const k of ['x0', 'y0', 'x1', 'y1']) best.box[k] = (best.box[k] + box[k]) / 2;   // smooth position
          if (st === 'cut') best.cutV = best.cutV || !!l.cutV;
        }
        if (best.state === 'unsure' && ++best.tries >= MAP.maxTries) best.state = 'accepted';
        best.col = l.col || 0;
      } else {
        const e = { box: { ...box }, key: l.key, state: st, cutV: st === 'cut' && !!l.cutV, missed: 0, tries: st === 'unsure' ? 1 : 0, col: l.col || 0 };
        this.entries.push(e);
        matched.add(e);
      }
    });

    // misdetections: an unsure/cut mark whose place was in view but nothing was read there
    const fov = this.fov(shot, video, region);
    this.lastFov = fov;
    if (!fov) return;
    this.entries = this.entries.filter(e => {
      if (matched.has(e) || DONE(e)) return true;
      const inView = e.box.x0 >= fov.x0 && e.box.x1 <= fov.x1 && e.box.y0 >= fov.y0 && e.box.y1 <= fov.y1;
      if (inView) e.missed++;
      return e.missed < MAP.missedDrop;
    });
  }

  /**
   * Top-down state of the page (first column only – a second page in view is ignored for progress).
   * @returns {{top: number|null, band: number|null, bottom: number|null, block: object|null,
   *   accepted: object[], good: number, unsure: number, total: number, done: boolean,
   *   cutBelow: boolean, cutAbove: boolean, lineH: number, twoPages: boolean}}
   */
  layout() {
    const lines = this.entries.filter(e => e.state !== 'cut' && (e.col || 0) === 0)
      .sort((a, b) => (a.box.y0 + a.box.y1) - (b.box.y0 + b.box.y1));
    const cuts = this.entries.filter(e => e.state === 'cut' && e.cutV && !this.entries.some(g => DONE(g) && overlap(g.box, e.box) > 0.3));
    const out = {
      top: null, band: null, bottom: null, block: null, accepted: [], good: 0, unsure: 0,
      total: lines.length, done: false, cutBelow: false, cutAbove: false, lineH: 0,
      twoPages: this.entries.some(e => e.col === 1),
    };
    if (!lines.length) { out.cutBelow = out.cutAbove = cuts.length > 0; return out; }
    out.lineH = median(lines.map(e => e.box.y1 - e.box.y0));
    out.top = lines[0].box.y0;
    out.bottom = lines[lines.length - 1].box.y1;
    // the band runs down while lines are done and follow each other without a large gap
    let band = out.top, open = true;
    for (const e of lines) {
      if (DONE(e)) out.good++; else out.unsure++;
      if (!open) continue;
      if (!DONE(e)) { open = false; out.block = e; continue; }
      if (e.box.y0 - band > out.lineH * MAP.gapFactor) {        // a line is probably missing here
        const gap = this.gapAt(band, e.box.y0);
        if (gap.accepted) out.accepted.push({ box: { x0: e.box.x0, x1: e.box.x1, y0: band + out.lineH * 0.4, y1: e.box.y0 - out.lineH * 0.4 } });
        else {
          open = false;
          out.block = { box: { x0: e.box.x0, x1: e.box.x1, y0: band, y1: e.box.y0 }, gap, tries: gap.tries };
          continue;
        }
      }
      band = e.box.y1;
      if (e.state === 'accepted') out.accepted.push(e);
    }
    out.band = band;
    out.cutBelow = cuts.some(e => e.box.y0 >= out.bottom - out.lineH);
    out.cutAbove = cuts.some(e => e.box.y1 <= out.top + out.lineH);
    out.done = open && !out.cutBelow && !out.cutAbove;
    return out;
  }

  /**
   * Draws the progress tint for the current frame: green from the top of the text down to the band,
   * amber stripes for accepted (unsure) lines, a pulsing yellow band at the line that needs a look.
   * Full width, only the vertical position follows the page – nothing small that could wobble.
   */
  drawBand(ctx, toScreen, W, H, t) {
    const L = this.lastLayout;
    if (!L || L.top === null || this.engineEpoch === null) return;
    const Y = y => toScreen({ x0: 0, y0: y, x1: 0, y1: y }, this.offset, this.engineEpoch)?.y0;
    const top = Y(L.top - L.lineH * 0.6), band = Y(L.band + L.lineH * 0.3);
    if (top == null || band == null) return;                   // track lost – shown again after re-alignment
    if (band > top) {
      const g = ctx.createLinearGradient(0, top, 0, band);
      g.addColorStop(0, 'rgba(52, 211, 153, .26)');
      g.addColorStop(1, 'rgba(52, 211, 153, .34)');
      ctx.fillStyle = g;
      ctx.fillRect(0, top, W, band - top);
      ctx.fillStyle = 'rgba(52, 211, 153, .95)';                // crisp "read up to here" edge
      ctx.fillRect(0, band - 1.5, W, 3);
      for (const e of L.accepted) {                             // accepted but unsure lines
        const y0 = Y(e.box.y0 - L.lineH * 0.2), y1 = Y(e.box.y1 + L.lineH * 0.2);
        if (y0 == null) continue;
        ctx.fillStyle = 'rgba(245, 158, 11, .32)';
        ctx.fillRect(0, y0, W, y1 - y0);
      }
    }
    if (L.block) {                                              // the line to hold the camera over
      const y0 = Y(L.block.box.y0 - L.lineH * 0.35), y1 = Y(L.block.box.y1 + L.lineH * 0.35);
      if (y0 != null) {
        const a = 0.22 + 0.16 * (0.5 + 0.5 * Math.sin(t / 260));
        ctx.fillStyle = `rgba(251, 191, 36, ${a.toFixed(3)})`;
        ctx.fillRect(0, y0, W, y1 - y0);
      }
    }
  }

  /** The record for a gap between y0 and y1 (created on first sight). */
  gapAt(y0, y1) {
    let g = this.gaps.find(q => Math.min(q.y1, y1) - Math.max(q.y0, y0) > (y1 - y0) * 0.5);
    if (!g) { g = { y0, y1, tries: 0, accepted: false }; this.gaps.push(g); }
    return g;
  }

  /**
   * Recomputes the layout (call after merge). A gap that was in view for a reading but still shows
   * no text counts as a try – after MAP.maxTries it is accepted (nothing readable there), so the band
   * can never get stuck on smudges, pictures or large spacing.
   */
  update() {
    let L = this.layout();
    const b = L.block, f = this.lastFov;
    if (b?.gap && f && b.box.y0 >= f.y0 && b.box.y1 <= f.y1) {
      if (++b.gap.tries >= MAP.maxTries) { b.gap.accepted = true; L = this.layout(); }
      else L.block.tries = b.gap.tries;
    }
    this.lastLayout = L;
    return L;
  }
}

