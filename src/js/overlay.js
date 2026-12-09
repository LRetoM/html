/**
 * Live marks on the camera image: every text line of the last OCR pass is highlighted
 * green (read for sure), yellow (unsure / blurry – aim here again) or faint (cut off at the edge).
 *
 * Marks follow the page: the frame they were read from becomes the stabilizer's tracking anchor,
 * and every live frame is registered against it. If the page cannot be found in the live image
 * (moved away too far), the marks are hidden and come back when it is in view again.
 *
 * Lines confirmed green stay green even if a later blurry frame reads garbage there
 * (spatial memory, carried over from one reading to the next while tracking holds).
 */

const STYLE = {
  good:   { fill: 'rgba(52, 211, 153, .30)', line: 'rgba(52, 211, 153, 1)' },
  unsure: { fill: 'rgba(251, 191, 36, .36)', line: 'rgba(251, 191, 36, 1)' },
  cut:    { fill: 'rgba(255, 255, 255, .10)', line: 'rgba(255, 255, 255, .40)' },
};
const MEMORY_MAX = 400;

const overlapRatio = (a, b) => {
  const w = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const h = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  if (w <= 0 || h <= 0) return 0;
  const area = r => (r.x1 - r.x0) * (r.y1 - r.y0);
  return (w * h) / Math.min(area(a), area(b));
};

export class Overlay {
  /** @param {HTMLCanvasElement} canvas  @param {HTMLVideoElement} video  @param {import('./stabilizer.js').Stabilizer} stabilizer */
  constructor(canvas, video, stabilizer) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.video = video;
    this.stab = stabilizer;
    this.items = null;
    this.shotId = 0;
    this.memory = [];
    this.memoryShot = 0;
    this.drawn = '';
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.resize();
  }

  resize() {
    const r = this.canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.cssW = r.width; this.cssH = r.height;
    this.canvas.width = Math.max(1, Math.round(r.width * dpr));
    this.canvas.height = Math.max(1, Math.round(r.height * dpr));
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.drawn = '';
    this.draw();
  }

  /**
   * Shows the result of one OCR pass.
   * @param {import('./stabilizer.js').Shot} shot
   * @param {import('./ocr.js').OcrLine[]} lines
   * @param {('good'|'unsure'|'cut')[]} states
   * @returns {('good'|'unsure'|'cut')[]} final states (after spatial memory)
   */
  show(shot, lines, states) {
    const k = (this.video.videoWidth || shot.canvas.width) / shot.canvas.width;   // frame px → video px

    // carry the memory into this shot's coordinates (only possible while tracking linked them)
    if (shot.link && shot.link.id === this.memoryShot) {
      for (const m of this.memory) { m.x0 += shot.link.x; m.x1 += shot.link.x; m.y0 += shot.link.y; m.y1 += shot.link.y; }
    } else {
      this.memory = [];
    }

    this.items = lines.map((l, i) => {
      const b = l.bbox;
      const box = { x0: b.x0 * k, y0: b.y0 * k, x1: b.x1 * k, y1: b.y1 * k, state: states[i] };
      if (box.state === 'unsure' && this.memory.some(m => overlapRatio(m, box) > 0.6)) box.state = 'good';
      return box;
    });
    for (const box of this.items) {
      if (box.state !== 'good') continue;
      this.memory = this.memory.filter(m => overlapRatio(m, box) < 0.6);
      this.memory.push({ ...box });
    }
    if (this.memory.length > MEMORY_MAX) this.memory.splice(0, this.memory.length - MEMORY_MAX);

    this.shotId = this.memoryShot = shot.id;
    this.stab.setAnchor(shot);
    this.drawn = '';
    this.draw();
    return this.items.map(b => b.state);
  }

  clear() {
    this.items = null;
    this.memory = [];
    this.memoryShot = 0;
    this.stab.setAnchor(null);
    this.drawn = '';
    this.draw();
  }

  /** Redraws when something changed (called on every stabilizer sample). */
  draw() {
    const { ctx, video } = this;
    const off = this.items ? this.stab.anchorOffset() : null;
    const visible = off && off.id === this.shotId && video.videoWidth;
    const sig = visible ? `${off.x.toFixed(1)},${off.y.toFixed(1)}` : 'none';
    if (sig === this.drawn) return;
    this.drawn = sig;
    ctx.clearRect(0, 0, this.cssW, this.cssH);
    if (!visible) return;

    // the video is shown with object-fit: contain → same mapping here
    const vw = video.videoWidth, vh = video.videoHeight;
    const s = Math.min(this.cssW / vw, this.cssH / vh);
    const ox = (this.cssW - vw * s) / 2 + off.x * s, oy = (this.cssH - vh * s) / 2 + off.y * s;

    for (const b of this.items) {
      const st = STYLE[b.state] || STYLE.unsure;
      const x = b.x0 * s + ox - 3, y = b.y0 * s + oy - 2;
      const w = (b.x1 - b.x0) * s + 6, h = (b.y1 - b.y0) * s + 4;
      ctx.fillStyle = st.fill;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x, y, w, h, Math.min(6, h / 2));
      else ctx.rect(x, y, w, h);
      ctx.fill();
      ctx.fillStyle = st.line;                                    // underline
      ctx.fillRect(x + 2, y + h - 2.5, w - 4, 2.5);
    }
  }
}
