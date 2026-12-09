import { CAMERA } from './config.js?v=0.6.0';

/**
 * Opens the back camera and attaches it to the video element.
 * Optional features (continuous focus, torch) are enabled only where the browser reports support.
 * @returns {Promise<{stream: MediaStream, track: MediaStreamTrack, torch: boolean}>}
 */
export async function openCamera(video, { onEnded } = {}) {
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    throw Object.assign(new Error('Camera needs a secure page (https://).'), { name: 'InsecureContext' });
  }
  const ideal = {
    facingMode: { ideal: 'environment' },
    width: { ideal: CAMERA.width },
    height: { ideal: CAMERA.height },
    frameRate: { ideal: CAMERA.frameRate },
  };
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: ideal, audio: false });
  } catch (e) {
    if (e?.name !== 'OverconstrainedError') throw e;
    stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });  // last-resort fallback
  }

  const track = stream.getVideoTracks()[0];
  if (onEnded) track.addEventListener('ended', onEnded);   // fires on device loss, not on track.stop()

  video.srcObject = stream;
  try {
    await video.play();
  } catch (e) {
    stream.getTracks().forEach(t => t.stop());
    video.srcObject = null;
    throw e;
  }

  const caps = typeof track.getCapabilities === 'function' ? track.getCapabilities() : {};
  if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
    track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
  }
  return { stream, track, torch: !!caps.torch };
}

export function closeCamera(cam, video) {
  cam?.stream.getTracks().forEach(t => t.stop());
  video.srcObject = null;
}

export function setTorch(cam, on) {
  return cam.track.applyConstraints({ advanced: [{ torch: on }] });
}

/** Human-readable camera errors. */
export function describeCameraError(e) {
  switch (e?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Camera access was blocked. Allow it for this site, then tap Start.';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'No usable camera found on this device.';
    case 'NotReadableError':
    case 'AbortError':
      return 'The camera is busy. Close other apps using it and try again.';
    default:
      return e?.message || String(e);
  }
}

/** Screen Wake Lock – keeps the display on while scanning (silently skipped where unsupported). */
export const wakeLock = {
  sentinel: null,
  async acquire() {
    try {
      if ('wakeLock' in navigator && !document.hidden && !this.sentinel) {
        this.sentinel = await navigator.wakeLock.request('screen');
        this.sentinel.addEventListener('release', () => { this.sentinel = null; });
      }
    } catch { /* not allowed / unsupported – scanning still works */ }
  },
  release() {
    this.sentinel?.release().catch(() => {});
    this.sentinel = null;
  },
};
