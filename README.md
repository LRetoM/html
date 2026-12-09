# Book Scanner

Scan book pages with your phone camera and turn them into text — live, in the browser.
OCR runs on the device (Tesseract.js / WebAssembly); camera images are never uploaded.

## Features

- **Software stabilization** – motion estimation, smoothing with hysteresis and sharpest-frame
  selection, so you can scan handheld without a tripod.
- **Automatic reading** – OCR runs whenever the image is steady; duplicate lines are merged and
  new pages are detected automatically.
- **Editable result** – your edits are kept; new scans are added below them.
- Copy, save as `.txt`, share (where supported), clear with undo. Text is saved locally in the browser.
- Flashlight button where the browser supports it (currently Chrome/Edge on Android).
- Screen stays awake while scanning; the camera is released when the app goes to the background.

## Project structure

```
index.html              App shell + Content-Security-Policy
assets/icons/           Favicon
src/css/main.css        Styles (liquid-glass UI, light/dark, reduced motion/transparency)
src/js/
  main.js               App wiring: start/stop, scan loop, controls
  config.js             All tunable values (camera, stabilizer, OCR, text matching)
  stabilizer.js         Motion estimation + steady detection + sharpest-frame capture
  camera.js             Camera access, torch, wake lock, error messages
  ocr.js                Tesseract worker loading + line extraction
  scan-document.js      Pages, de-duplication, page detection, edits, persistence
  ui.js                 All DOM updates
```

No build step and no dependencies to install: the files are served as-is (native ES modules).

## Run locally

The camera only works in a secure context (`https://` or `http://localhost`).

```sh
npx serve .            # or: python3 -m http.server 8080
```

Then open `http://localhost:3000` (desktop). To test on a phone, deploy to an HTTPS host
(e.g. GitHub Pages) — a plain `http://192.168.x.x` address will not get camera access.

## Tuning

Append `?debug` to the URL to see live values on the camera view (motion, steadiness state,
sharpness, OCR time). Adjust the thresholds in `src/js/config.js`.

## Security

- Strict CSP: scripts only from this site and the pinned Tesseract files on jsDelivr; no inline scripts or styles.
- Tesseract.js `7.0.0`, its core and the language data are pinned to exact versions; the main
  script is verified with Subresource Integrity.
- Stored text is validated before it is loaded.

## Browser support

Current Safari (iOS/macOS 16+), Chrome, Edge and Firefox. Optional features (torch, wake lock,
vibration, share) are feature-detected and simply hidden or skipped where unavailable.
