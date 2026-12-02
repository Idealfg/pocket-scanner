// Text-quality test: a realistic, slightly blurry phone photo of a page with thin grey text.
// Writes each filter result as PNG-ready raw files plus the true text, so OCR can score them.
// Usage: node test/run-quality.js <photoLongSide>   (3000 = old app limit, 4032 = full iPhone photo)
const fs = require('fs'), path = require('path');
const cvm = require('../vendor/opencv.js');
require('../scan-core.js');
const S = globalThis.ScanCore;
const dir = path.join(__dirname, 'out', 'quality');
fs.mkdirSync(dir, { recursive: true });
const LONG = Number(process.argv[2] || 4032);

const WORDS = ('account balance invoice payment due date total amount customer address street city number ' +
  'reference order delivery service monthly charge interest rate agreement signature witness clause section ' +
  'insurance policy vehicle registration renewal licence fee period terms conditions apply please return').split(' ');
let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

function makePage(cv) {
  const p = new cv.Mat(2339, 1654, cv.CV_8UC4, new cv.Scalar(246, 244, 236, 255));
  const lines = [];
  for (let i = 0; i < 44; i++) {
    const n = 6 + Math.floor(rnd() * 3);
    const words = []; for (let k = 0; k < n; k++) words.push(WORDS[Math.floor(rnd() * WORDS.length)]);
    const line = words.join(' ') + ' ' + Math.floor(rnd() * 9000 + 1000);
    lines.push(line);
    // thin, grey "laser print" text, about 10 pt at 200 dpi
    cv.putText(p, line, new cv.Point(130, 200 + i * 46), cv.FONT_HERSHEY_SIMPLEX, 0.82, new cv.Scalar(70, 70, 78, 255), 2, cv.LINE_AA);
  }
  return { p, lines };
}

function run(cv) {
  const { p: page, lines } = makePage(cv);
  fs.writeFileSync(path.join(dir, 'truth.txt'), lines.join('\n'));
  // iPhone photo: 3024 x 4032, page tilted, out of focus a little, uneven light
  const W = 3024, H = 4032;
  const photo = new cv.Mat(H, W, cv.CV_8UC4, new cv.Scalar(95, 70, 50, 255));
  const quad = [[420, 520], [2650, 430], [2780, 3620], [300, 3540]];
  const from = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, 1654, 0, 1654, 2339, 0, 2339]);
  const to = cv.matFromArray(4, 1, cv.CV_32FC2, quad.flat());
  const M = cv.getPerspectiveTransform(from, to);
  cv.warpPerspective(page, photo, M, new cv.Size(W, H), cv.INTER_CUBIC, cv.BORDER_TRANSPARENT, new cv.Scalar());
  cv.GaussianBlur(photo, photo, new cv.Size(0, 0), 2.2); // focus blur + lens softness
  const d = photo.data;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4;
    const f = (0.62 + 0.38 * (x / W)) * (0.85 + 0.15 * (y / H));
    const n = (rnd() - 0.5) * 14;
    d[i] = d[i] * f + n; d[i + 1] = d[i + 1] * f + n; d[i + 2] = d[i + 2] * f * 0.97 + n;
  }
  // the app limit: shrink the photo so its long side is LONG
  const s = Math.min(1, LONG / H);
  const shot = new cv.Mat();
  cv.resize(photo, shot, new cv.Size(Math.round(W * s), Math.round(H * s)), 0, 0, cv.INTER_AREA);
  const img = { width: shot.cols, height: shot.rows, data: new Uint8ClampedArray(shot.data) };
  const det = S.detectPage(cv, img);
  const flat = S.warpPage(cv, img, det.corners, 'a4', 0);
  for (const f of ['original', 'magic', 'gray', 'bw']) {
    const r = S.applyFilter(cv, flat, f);
    fs.writeFileSync(path.join(dir, `${LONG}-${f}.rgba`), Buffer.from(r.data.buffer));
    fs.writeFileSync(path.join(dir, `${LONG}-${f}.json`), JSON.stringify({ w: r.width, h: r.height }));
  }
  [page, photo, from, to, M, shot].forEach((m) => m.delete());
}
if (cvm.Mat) run(cvm); else cvm.onRuntimeInitialized = () => { run(cvm); process.exit(0); };
