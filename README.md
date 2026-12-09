# Book Scanner

Scan book pages with your phone camera and turn them into text — live, in the browser.
OCR runs on the device (Tesseract.js / WebAssembly); camera images are never uploaded.

## Features

- **Software stabilization** – motion estimation, smoothing with hysteresis and sharpest-frame
  selection, so you can scan handheld without a tripod.
- **Automatic reading** – OCR runs whenever the image is steady; new pages are detected automatically.
- **Live marks on the camera image** – every line is highlighted green (read for sure) or yellow
  (unsure/blurry – aim there again); faint marks show lines not fully in view. The marks follow the
  page as the camera moves. A progress readout shows how much of the view is read, and the app
  says when the page is completely read. A clearer re-read replaces a weak reading.
- **Pause** – the camera stays on but nothing is read (e.g. while turning pages or when other text
  is in view). Continue picks up in the same document. Shortcut: Space.
- **Never reads text twice** – every line is checked against the whole book (fuzzy, OCR typos
  tolerated). Going back to an earlier page only fills in lines that were missing there; lines cut
  off at the frame edge are ignored or later replaced by the complete line.
- **PDF book export** – title, author, page size (A5 book / A4 / Letter), optional title page.
  Typeset in Crimson Text with justified paragraphs, chapter openings, running heads and page numbers.
- **Editable result** – your edits are kept; new scans are added below them.
- Copy, save as `.txt`, share (where supported), clear with undo. Text is saved locally in the browser.
- Portrait and landscape on phones, tablets and desktop; the preview always shows exactly the frame OCR reads.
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
  stabilizer.js         Motion estimation + steady detection + sharpest-frame capture + motion tracking
  overlay.js            Green/yellow line marks drawn over the camera image
  camera.js             Camera access, torch, wake lock, error messages
  ocr.js                Tesseract worker loading + line extraction (drops cut-off lines)
  scan-document.js      Pages, whole-book duplicate index, page detection, edits, persistence
  reflow.js             Lines → paragraphs/chapters (de-hyphenation, page numbers & running heads removed)
  pdf.js                Book typesetting with jsPDF (loaded on first use)
  pdf-dialog.js         "Create PDF book" dialog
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
- jsPDF `4.2.1` and the Crimson Text font files (pinned Google Fonts commit) are loaded only when a
  PDF is created, each verified with Subresource Integrity.
- Stored text is validated before it is loaded.

## Browser support

Current Safari (iOS/macOS 16+), Chrome, Edge and Firefox. Optional features (torch, wake lock,
vibration, share) are feature-detected and simply hidden or skipped where unavailable.
