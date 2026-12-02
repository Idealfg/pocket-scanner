// Clean-up + book test. Writes before/after images to test/out/clean.
const fs = require('fs'), path = require('path');
const cvm = require('../vendor/opencv.js');
require('../scan-core.js');
const S = globalThis.ScanCore;
const dir = path.join(__dirname, 'out', 'clean');
fs.mkdirSync(dir, { recursive: true });
const save = (im, name) => {
  fs.writeFileSync(path.join(dir, name + '.rgba'), Buffer.from(im.data.buffer));
  fs.writeFileSync(path.join(dir, name + '.json'), JSON.stringify({ w: im.width, h: im.height }));
};
const toImg = (m) => ({ width: m.cols, height: m.rows, data: new Uint8ClampedArray(m.data) });
const P = (x, y) => ({ x, y });

function textPage(cv, title, seed) {
  const p = new cv.Mat(2339, 1654, cv.CV_8UC4, new cv.Scalar(246, 243, 235, 255));
  cv.rectangle(p, new cv.Point(130, 110), new cv.Point(1524, 230), new cv.Scalar(25, 70, 170, 255), -1); // printed blue bar
  cv.putText(p, title, new cv.Point(160, 195), cv.FONT_HERSHEY_SIMPLEX, 2.2, new cv.Scalar(255, 255, 255, 255), 5, cv.LINE_AA);
  for (let i = 0; i < 36; i++) {
    cv.putText(p, `Clause ${i + 1}: the tenant pays the monthly amount of ${1000 + seed * 37 + i * 13} on time`, new cv.Point(150, 320 + i * 54), cv.FONT_HERSHEY_SIMPLEX, 0.95, new cv.Scalar(35, 35, 40, 255), 2, cv.LINE_AA);
  }
  return p;
}

function run(cv) {
  // ---- clean-up ----
  const p = textPage(cv, 'LEASE AGREEMENT', 1);
  // blue pen: scribbles and a circled word
  const blue = new cv.Scalar(30, 60, 200, 255);
  cv.ellipse(p, new cv.Point(560, 640), new cv.Size(200, 45), 0, 0, 360, blue, 4, cv.LINE_AA);
  for (let k = 0; k < 6; k++) cv.line(p, new cv.Point(900 + k * 18, 1180), new cv.Point(1180 + k * 10, 1250 + k * 6), blue, 3, cv.LINE_AA);
  // red pen underline
  cv.line(p, new cv.Point(150, 1395), new cv.Point(1250, 1400), new cv.Scalar(210, 30, 30, 255), 4, cv.LINE_AA);
  // black handwriting in the right margin
  cv.putText(p, 'call Jan', new cv.Point(1300, 2150), cv.FONT_HERSHEY_SCRIPT_SIMPLEX, 1.6, new cv.Scalar(20, 20, 25, 255), 3, cv.LINE_AA);
  // a thumb on the left edge, with a soft shadow
  cv.ellipse(p, new cv.Point(30, 1800), new cv.Size(150, 95), 10, 0, 360, new cv.Scalar(150, 120, 110, 255), -1, cv.LINE_AA);
  cv.ellipse(p, new cv.Point(0, 1790), new cv.Size(130, 80), 10, 0, 360, new cv.Scalar(222, 170, 140, 255), -1, cv.LINE_AA);
  const img = toImg(p); p.delete();
  save(img, 'before');
  let t = Date.now();
  const r = S.cleanPage(cv, img, {
    blue: true, red: true, fingers: true,
    boxes: [{ kind: 'handwriting', box: [1290, 2090, 1620, 2175], on: true }],
    strokes: [{ r: 14, pts: [[200, 2250], [400, 2252]] }],
  });
  console.log('clean ms', Date.now() - t, 'counts', JSON.stringify(r.counts));
  save(r.img, 'after');
  save(S.applyFilter(cv, r.img, 'magic'), 'after-magic');

  // ---- book: two pages with a dark fold ----
  const L = textPage(cv, 'PAGE 12', 2), R = textPage(cv, 'PAGE 13', 3);
  const spread = new cv.Mat(2339, 3308, cv.CV_8UC4);
  L.copyTo(spread.roi(new cv.Rect(0, 0, 1654, 2339)));
  R.copyTo(spread.roi(new cv.Rect(1654, 0, 1654, 2339)));
  const sd = spread.data;
  for (let y = 0; y < 2339; y++) for (let x = 1500; x < 1810; x++) {
    const f = 1 - 0.55 * Math.exp(-((x - 1654) ** 2) / (2 * 45 * 45));
    const i = (y * 3308 + x) * 4; sd[i] *= f; sd[i + 1] *= f; sd[i + 2] *= f;
  }
  const W = 4032, H = 3024;
  const photo = new cv.Mat(H, W, cv.CV_8UC4, new cv.Scalar(70, 55, 45, 255));
  const quad = [[300, 380], [3760, 330], [3820, 2700], [240, 2760]];
  const from = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, 3308, 0, 3308, 2339, 0, 2339]);
  const to = cv.matFromArray(4, 1, cv.CV_32FC2, quad.flat());
  const M = cv.getPerspectiveTransform(from, to);
  cv.warpPerspective(spread, photo, M, new cv.Size(W, H), cv.INTER_CUBIC, cv.BORDER_TRANSPARENT, new cv.Scalar());
  const pimg = toImg(photo);
  const det = S.detectPage(cv, pimg);
  const sp = S.warpSpread(cv, pimg, det.corners);
  const spine = S.findSpine(cv, sp);
  console.log('book: detect', det.found, 'spine at', spine, 'of', sp.width, '(true middle', sp.width / 2, ')');
  save(S.applyFilter(cv, S.cropScale(cv, sp, 0, spine, 1654, 2339), 'magic'), 'book-left');
  save(S.applyFilter(cv, S.cropScale(cv, sp, spine, sp.width, 1654, 2339), 'magic'), 'book-right');
  [L, R, spread, photo, from, to, M].forEach((m) => m.delete());
}
if (cvm.Mat) run(cvm); else cvm.onRuntimeInitialized = () => { run(cvm); process.exit(0); };
