// Makes three fake phone photos for the browser test: a page with pen marks and a thumb,
// a two-page book spread, and a curved page. Writes raw RGBA + size; test/to-jpg.py turns them into JPEGs.
const fs = require('fs'), path = require('path');
const cvm = require('../vendor/opencv.js');
const dir = path.join(__dirname, 'out', 'photos');
fs.mkdirSync(dir, { recursive: true });

function textPage(cv, title, seed) {
  const p = new cv.Mat(2339, 1654, cv.CV_8UC4, new cv.Scalar(246, 243, 235, 255));
  cv.rectangle(p, new cv.Point(130, 110), new cv.Point(1524, 230), new cv.Scalar(25, 70, 170, 255), -1);
  cv.putText(p, title, new cv.Point(160, 195), cv.FONT_HERSHEY_SIMPLEX, 2.2, new cv.Scalar(255, 255, 255, 255), 5, cv.LINE_AA);
  for (let i = 0; i < 36; i++) {
    cv.putText(p, `Clause ${i + 1}: the tenant pays the monthly amount of ${1000 + seed * 37 + i * 13} on time`, new cv.Point(150, 320 + i * 54), cv.FONT_HERSHEY_SIMPLEX, 0.95, new cv.Scalar(35, 35, 40, 255), 2, cv.LINE_AA);
  }
  return p;
}

function place(cv, src, W, H, quad, name, remap) {
  const photo = new cv.Mat(H, W, cv.CV_8UC4, new cv.Scalar(70, 55, 45, 255));
  const from = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, src.cols, 0, src.cols, src.rows, 0, src.rows]);
  const to = cv.matFromArray(4, 1, cv.CV_32FC2, quad.flat());
  const M = cv.getPerspectiveTransform(from, to);
  cv.warpPerspective(src, photo, M, new cv.Size(W, H), cv.INTER_CUBIC, cv.BORDER_TRANSPARENT, new cv.Scalar());
  cv.GaussianBlur(photo, photo, new cv.Size(0, 0), 1.0);
  fs.writeFileSync(path.join(dir, name + '.rgba'), Buffer.from(photo.data));
  fs.writeFileSync(path.join(dir, name + '.json'), JSON.stringify({ w: W, h: H }));
  [photo, from, to, M].forEach((m) => m.delete());
}

function run(cv) {
  // 1. page with blue/red pen, margin handwriting and a thumb
  const p = textPage(cv, 'LEASE AGREEMENT', 1);
  const blue = new cv.Scalar(30, 60, 200, 255);
  cv.ellipse(p, new cv.Point(560, 640), new cv.Size(200, 45), 0, 0, 360, blue, 4, cv.LINE_AA);
  cv.line(p, new cv.Point(150, 1395), new cv.Point(1250, 1400), new cv.Scalar(210, 30, 30, 255), 4, cv.LINE_AA);
  cv.putText(p, 'call Jan', new cv.Point(1300, 2150), cv.FONT_HERSHEY_SCRIPT_SIMPLEX, 1.6, new cv.Scalar(20, 20, 25, 255), 3, cv.LINE_AA);
  cv.ellipse(p, new cv.Point(0, 1790), new cv.Size(130, 80), 10, 0, 360, new cv.Scalar(222, 170, 140, 255), -1, cv.LINE_AA);
  place(cv, p, 3024, 4032, [[380, 470], [2680, 430], [2740, 3600], [320, 3640]], 'clean-photo');
  p.delete();

  // 2. book spread with a dark fold
  const L = textPage(cv, 'PAGE 12', 2), R = textPage(cv, 'PAGE 13', 3);
  const spread = new cv.Mat(2339, 3308, cv.CV_8UC4);
  L.copyTo(spread.roi(new cv.Rect(0, 0, 1654, 2339)));
  R.copyTo(spread.roi(new cv.Rect(1654, 0, 1654, 2339)));
  const sd = spread.data;
  for (let y = 0; y < 2339; y++) for (let x = 1500; x < 1810; x++) {
    const f = 1 - 0.55 * Math.exp(-((x - 1654) ** 2) / (2 * 45 * 45));
    const i = (y * 3308 + x) * 4; sd[i] *= f; sd[i + 1] *= f; sd[i + 2] *= f;
  }
  place(cv, spread, 4032, 3024, [[300, 380], [3760, 330], [3820, 2700], [240, 2760]], 'book-photo');

  // 3. a till slip: 80 mm wide, long and thin
  const slip = new cv.Mat(2400, 630, cv.CV_8UC4, new cv.Scalar(250, 250, 246, 255));
  cv.putText(slip, 'SPAR KLOOF', new cv.Point(150, 120), cv.FONT_HERSHEY_SIMPLEX, 1.4, new cv.Scalar(20, 20, 20, 255), 3, cv.LINE_AA);
  for (let i = 0; i < 30; i++) cv.putText(slip, `Item ${i + 1} ........ R${(12 + i * 3.5).toFixed(2)}`, new cv.Point(40, 240 + i * 62), cv.FONT_HERSHEY_SIMPLEX, 0.9, new cv.Scalar(40, 40, 40, 255), 2, cv.LINE_AA);
  place(cv, slip, 3024, 4032, [[1150, 300], [1880, 330], [1860, 3700], [1120, 3680]], 'slip-photo');
  slip.delete();
  [L, R, spread].forEach((m) => m.delete());
}
if (cvm.Mat) run(cvm); else cvm.onRuntimeInitialized = () => { run(cvm); process.exit(0); };
