import { PHOTO } from './config.js?v=0.7.0';

/**
 * Background still photos via ImageCapture.takePhoto (Chrome/Edge on Android, some desktop webcams).
 * The user never sees them – they are only an extra-sharp source for OCR. Not available on
 * iOS Safari and Firefox; there the sharpest video frame is used (see CameraEngine).
 *
 * Safety: no flash, a timeout, and automatic switch-off after a visible preview stall or repeated
 * failures, so a device that handles it badly falls back to video frames by itself.
 */
export class PhotoCapture {
  static supported(track) {
    return PHOTO.mode !== 'off' && typeof window.ImageCapture === 'function' && track?.readyState === 'live';
  }

  constructor(track) {
    this.track = track;
    this.capture = new window.ImageCapture(track);
    this.options = {};
    this.disabledReason = '';
    this.failures = 0;
    this.taken = 0;
    this.used = 0;
    this.rotation = 1;             // direction to turn a photo whose orientation differs from the stream
  }

  get usable() { return !this.disabledReason && this.track.readyState === 'live'; }

  async prepare() {
    try {
      const caps = await this.capture.getPhotoCapabilities();
      const w = caps?.imageWidth;
      if (w?.max) this.options.imageWidth = Math.min(w.max, PHOTO.maxWidth);
      if (Array.isArray(caps?.fillLightMode) && caps.fillLightMode.includes('off')) this.options.fillLightMode = 'off';
    } catch {
      this.disable('no photo capabilities');
    }
  }

  /** @returns {Promise<ImageBitmap|null>} */
  async take() {
    if (!this.usable) return null;
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('photo timeout')), PHOTO.timeoutMs));
    try {
      let blob;
      try {
        blob = await Promise.race([this.capture.takePhoto(this.options), timeout]);
      } catch (e) {
        if (!this.options.imageWidth || /timeout/.test(e?.message)) throw e;
        delete this.options.imageWidth;                       // width not accepted → camera default
        blob = await Promise.race([this.capture.takePhoto(this.options), timeout]);
      }
      this.taken++;
      return await createImageBitmap(blob);                   // EXIF orientation applied by default
    } catch (e) {
      this.fail(e?.message || 'photo failed');
      return null;
    }
  }

  ok() { this.failures = 0; this.used++; }

  /** The photo's text did not match the view – maybe turned the wrong way: try the other direction. */
  mismatch() {
    this.rotation = -this.rotation;
    this.fail('photo text did not match the view');
  }

  fail(reason) {
    this.lastError = reason;
    if (++this.failures >= 3) this.disable(reason);
  }

  disable(reason) {
    if (!this.disabledReason) {
      this.disabledReason = reason;
      console.info('[photo] background photos off:', reason);
    }
  }
}
