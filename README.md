# Pocket Scanner

A document scanner that runs fully on your phone, as a web app on the home screen.
Photos never leave the phone.

## What it does (stage 1)
- Take a photo (or pick photos) of a page.
- Finds the page edges; you can drag the 4 corners (with a magnifier).
- Straightens the page to A4, Letter or its own shape, at 200 dpi.
- Six filters: Magic, No shadow, Original, Lighten, Grey, B&W.
- Rotate, re-crop, retake, delete pages.
- Multi-page PDF: colour pages as JPEG, B&W pages as 1-bit images (about 50 KB per page).
- Share or save the PDF through the iPhone share sheet (Files, iCloud Drive, Mail…).
- Works offline after the first visit. The current document is kept on the phone.

## How it works
| File | Job |
|---|---|
| `scan-core.js` | Page detection (edge lines + brightness + colour strength, each candidate scored by how well its sides sit on real edges), perspective straightening, filters (paper-colour estimate and division for shadow removal, levels, saturation, sharpening, adaptive threshold). |
| `scan-worker.js` | Loads OpenCV.js (WebAssembly) in a background worker and runs scan jobs. |
| `pdf-build.js` | Builds the PDF with pdf-lib. |
| `app.js`, `store.js` | Screens, camera input, crop handles, IndexedDB storage. |
| `sw.js` | Offline cache. Bump `VERSION` on every release. |

## Tests
- `node test/run-core.js` – fake phone photos through detection and all filters (writes `test/out`).
- `node test/run-pdf.js` – builds a 2-page PDF.
- `node test/run-quality.js 4032 && python3 -I test/score-ocr.py test/out/quality` – blurry-photo text test; Tesseract scores how readable each filter makes the text.
- `node test/e2e.mjs <app-dir> <photo.jpg> <out-dir>` – full flow in headless Chrome (needs `puppeteer-core`).

Libraries: OpenCV.js 4.10.0 (Apache 2.0), pdf-lib 1.17.1 (MIT), in `vendor/`.
