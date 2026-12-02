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

## Stage 2 (book pages and clean-up)
- **Book: 2 pages** switch on the crop screen: one photo of an open book becomes two pages; the app finds the fold.
- **Flatten**: straightens curved book pages with the free UVDoc model on the phone (about 32 MB, downloaded once,
  then offline). It only moves pixels, so it cannot change letters. Always shown before/after with Keep or Undo.
- **Clean up**: removes blue and red pen, fingers at the page edge, and anything you rub out with the eraser;
  fills with the paper colour. Printed coloured shapes (headings, logos) and black print under pen lines are kept.
- **Find marks (Claude)**: optional. Sends a small copy of the page to the Examplr server
  (`https://review.examplr.co.za/api/scanner/marks`, factory repo `apps/dash/app/api/scanner/marks`), where
  Claude Haiku 5.5 finds handwriting, signatures, fingers and stains. The server holds the Claude key; the phone
  holds only the Examplr password (Settings). Claude only returns boxes; the phone removes them. Signatures are
  kept unless you tap them. About R0.01 per page; the server has its own $20 monthly limit.

## Stage 3 (sizes and batch)
- **Sizes** on the crop screen: A4, Letter, Legal, A5, A6, till slips 80 mm and 58 mm wide (the length is
  measured from the photo), ID card / licence (85.6 x 54 mm), passport / ID book page (125 x 88 mm), business
  card (90 x 50 mm), or Fit page. A long thin page is set to Slip 80 mm and a card-shaped one to ID card by itself.
  Small documents get up to 400 dots per inch.
- **Batch**: the camera stays open; every tap adds a page to the same document, straightened in the background.
- Hosted at https://examplr.co.za/scanner (backup copy: https://idealfg.github.io/pocket-scanner/).

## How it works
| File | Job |
|---|---|
| `scan-core.js` | Page detection (edge lines + brightness + colour strength, each candidate scored by how well its sides sit on real edges), perspective straightening, filters (paper-colour estimate and division for shadow removal, levels, saturation, sharpening, adaptive threshold). |
| `scan-worker.js` | Loads OpenCV.js (WebAssembly) in a background worker and runs scan jobs. |
| `pdf-build.js` | Builds the PDF with pdf-lib. |
| `app.js`, `store.js` | Screens, camera input, crop handles, IndexedDB storage. |
| `ml-worker.js` | Runs the UVDoc flattening model with ONNX Runtime Web (WASM, one thread); caches the model. |
| `marks.js` | "Find marks": posts the page to the Examplr server with the password header `x-scanner-code`. (`vendor/claude.js` is no longer used.) |
| `sw.js` | Offline cache. Bump `VERSION` on every release. |

## Tests
- `node test/run-core.js` – fake phone photos through detection and all filters (writes `test/out`).
- `node test/run-pdf.js` – builds a 2-page PDF.
- `node test/run-quality.js 4032 && python3 -I test/score-ocr.py test/out/quality` – blurry-photo text test; Tesseract scores how readable each filter makes the text.
- `node test/e2e.mjs <app-dir> <photo.jpg> <out-dir>` – full flow in headless Chrome (needs `puppeteer-core`).

- `python3 test/make-shadow-slip.py test/real/slip-original.png test/real/slipshadow && node test/run-shadow.js` – a sharp blue shadow over part of a narrow slip must leave no patch (local only: uses FG's slip, which is not in the repo).
- `node test/run-clean.js` – pen, finger, handwriting box and eraser removal, plus the book split.
- `node test/run-flatten.js models/UVDoc_grid.onnx <node_modules>` – curved page with and without flattening.
- `node test/e2e-stage2.mjs <app-dir> test/out/photos <out-dir>` – clean-up (fake Claude answer), flatten, book, PDF in headless Chrome. Make the photos first with `node test/make-photos.js`.

Libraries and models: OpenCV.js 4.10.0 (Apache 2.0), pdf-lib 1.17.1 (MIT), ONNX Runtime Web 1.20.1 (MIT),
Anthropic TypeScript SDK (MIT) and zod (MIT) in `vendor/`. UVDoc grid model (Verhoeven, Magne, Sorkine-Hornung,
ETH Zurich; MIT; ONNX export Apache 2.0, huggingface.co/fredcallagan/uvdoc-grid-onnx) in `models/`.
