/**
 * Live marks on the camera image: every text line of the last OCR pass is highlighted
 * green (read for sure), yellow (unsure / blurry – aim here again) or faint (cut off at the edge).
 *
 * Marks follow the page: line boxes are stored in "track space" (frame position minus the
 * stabilizer's accumulated camera motion at capture time) and drawn at the current motion offset.
 * If the stabilizer loses track (fast move), marks are hidden until the next OCR pass.
 *
 * Lines confirmed green stay green in this view even if a later blurry frame reads garbage
 * there (spatial memory per tracking epoch).
 */

const STYLE = {
  good:   { fill: 'rgba(52, 211, 153, .24)', line: 'rgba(52, 211, 153, .95)' },
  unsure: { fill: 'rgba(251, 191, 36, .30)', line: 'rgba(251, 191, 36, 1)' },
  cut:    { fill: 'rgba(255, 255, 255, .07)', line: 'rgba(255, 255, 255, .30)' },
};
const MEMORY_MAX = 400;

const overlapRatio = (a, b) => {
  const w = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const h = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  if (w <= 0 || h <= 0) return 0;
  const inter = w * h;
  const area = r => (r.x1 - r.x0) * (r.y1 - r.y0);
  return inter / Math.min(area(a), area(b));
};

export class Overlay {
  /** @param {HTMLCanvasElement} canvas  @param {HTMLVideoElement} video  @param {import('./stabilizer.js').Stabilizer} stabilizer */
  constructor(canvas, video, stabilizer) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.video = video;
    this.stab = stabilizer;
    this.items = null;
    this.epoch = -1;
    this.memory = [];
    this.memoryEpoch = -1;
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
   * @param {{canvas: HTMLCanvasElement, trackX: number, trackY: number, epoch: number}} shot
   * @param {import('./ocr.js').OcrLine[]} lines
   * @param {('good'|'unsure'|'cut')[]} states
   * @returns {('good'|'unsure'|'cut')[]} final states (after spatial memory)
   */
  show(shot, lines, states) {
    const k = (this.video.videoWidth || shot.canvas.width) / shot.canvas.width;   // frame px → video px
    if (this.memoryEpoch !== shot.epoch) { this.memory = []; this.memoryEpoch = shot.epoch; }

    this.items = lines.map((l, i) => {
      const b = l.bbox;
      const box = {
        x0: b.x0 * k - shot.trackX, y0: b.y0 * k - shot.trackY,
        x1: b.x1 * k - shot.trackX, y1: b.y1 * k - shot.trackY,
        state: states[i],
      };
      if (box.state === 'unsure' && this.memory.some(m => overlapRatio(m, box) > 0.6)) box.state = 'good';
      return box;
    });

    for (const box of this.items) {
      if (box.state !== 'good') continue;
      this.memory = this.memory.filter(m => overlapRatio(m, box) < 0.6);
      this.memory.push(box);
    }
    if (this.memory.length > MEMORY_MAX) this.memory.splice(0, this.memory.length - MEMORY_MAX);

    this.epoch = shot.epoch;
    this.drawn = '';
    this.draw();
    return this.items.map(b => b.state);
  }

  clear() {
    this.items = null;
    this.memory = [];
    this.drawn = '';
    this.draw();
  }

  /** Redraws when something changed (called on every stabilizer sample). */
  draw() {
    const { ctx, stab, video } = this;
    const visible = this.items && stab.epoch === this.epoch && video.videoWidth;
    const sig = visible ? `${stab.trackX.toFixed(1)},${stab.trackY.toFixed(1)}` : 'none';
    if (sig === this.drawn) return;
    this.drawn = sig;
    ctx.clearRect(0, 0, this.cssW, this.cssH);
    if (!visible) return;

    // video is shown with object-fit: contain → same mapping here
    const vw = video.videoWidth, vh = video.videoHeight;
    const s = Math.min(this.cssW / vw, this.cssH / vh);
    const ox = (this.cssW - vw * s) / 2, oy = (this.cssH - vh * s) / 2;

    for (const b of this.items) {
      const st = STYLE[b.state] || STYLE.unsure;
      const x = (b.x0 + stab.trackX) * s + ox - 3;
      const y = (b.y0 + stab.trackY) * s + oy - 2;
      const w = (b.x1 - b.x0) * s + 6;
      const h = (b.y1 - b.y0) * s + 4;
      ctx.fillStyle = st.fill;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x, y, w, h, Math.min(6, h / 2));
      else ctx.rect(x, y, w, h);
      ctx.fill();
      ctx.fillStyle = st.line;                                    // underline
      ctx.fillRect(x + 2, y + h - 2, w - 4, 2);
    }
  }
}
