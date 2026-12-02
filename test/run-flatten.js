// Flatten test: a curved book page photo, scanned with and without the UVDoc model.
// Writes raw outputs for test/score-ocr.py. Needs onnxruntime-node (installed next to puppeteer in ../e2e).
// Usage: node test/run-flatten.js <path-to-UVDoc_grid.onnx> <node_modules dir>
const fs = require('fs'), path = require('path');
const ort = require(path.join(path.resolve(process.argv[3]), 'onnxruntime-node'));
const cvm = require('../vendor/opencv.js');
require('../scan-core.js');
const S = globalThis.ScanCore;
const dir = path.join(__dirname, 'out', 'flatten');
fs.mkdirSync(dir, { recursive: true });

const WORDS = ('account balance invoice payment due date total amount customer address street city number ' +
  'reference order delivery service monthly charge interest rate agreement signature witness clause section').split(' ');
let seed = 11; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

function makePage(cv) {
  const p = new cv.Mat(2339, 1654, cv.CV_8UC4, new cv.Scalar(244, 240, 228, 255));
  const lines = [];
  for (let i = 0; i < 40; i++) {
    const words = []; for (let k = 0; k < 6; k++) words.push(WORDS[Math.floor(rnd() * WORDS.length)]);
    const line = words.join(' ') + ' ' + Math.floor(rnd() * 9000 + 1000);
    lines.push(line);
    cv.putText(p, line, new cv.Point(150, 220 + i * 50), cv.FONT_HERSHEY_SIMPLEX, 0.95, new cv.Scalar(40, 40, 45, 255), 2, cv.LINE_AA);
  }
  return { p, lines };
}

/** Bend the page like an open book: strong curl near the spine (left), flat on the right. */
function curl(cv, page) {
  const W = page.cols, H = page.rows;
  const mx = new cv.Mat(H, W, cv.CV_32F), my = new cv.Mat(H, W, cv.CV_32F);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const u = x / W, v = y / H, t = 1 - u;        // t = 1 at the spine
    const pu = u - 0.10 * u * t * t;              // squeeze near the spine
    const pv = 0.5 + (v - 0.5) / (1 + 0.16 * t * t) - 0.05 * t * t; // lines bow near the spine
    mx.data32F[y * W + x] = pu * W; my.data32F[y * W + x] = pv * H;
  }
  const out = new cv.Mat();
  cv.remap(page, out, mx, my, cv.INTER_LINEAR, cv.BORDER_CONSTANT, new cv.Scalar(0, 0, 0, 0));
  mx.delete(); my.delete();
  return out;
}

async function run(cv) {
  const { p: page, lines } = makePage(cv);
  fs.writeFileSync(path.join(dir, 'truth.txt'), lines.join('\n'));
  const curled = curl(cv, page);
  // place on a dark table in a phone photo with mild perspective
  const W = 3024, H = 4032;
  const photo = new cv.Mat(H, W, cv.CV_8UC4, new cv.Scalar(60, 45, 35, 255));
  const quad = [[380, 520], [2700, 480], [2760, 3560], [330, 3600]];
  const from = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, 1654, 0, 1654, 2339, 0, 2339]);
  const to = cv.matFromArray(4, 1, cv.CV_32FC2, quad.flat());
  const M = cv.getPerspectiveTransform(from, to);
  cv.warpPerspective(curled, photo, M, new cv.Size(W, H), cv.INTER_CUBIC, cv.BORDER_TRANSPARENT, new cv.Scalar());
  cv.GaussianBlur(photo, photo, new cv.Size(0, 0), 1.2);
  const img = { width: W, height: H, data: new Uint8ClampedArray(photo.data) };
  const small = S.shrink(cv, img, 900);
  const save = (im, name) => {
    fs.writeFileSync(path.join(dir, name + '.rgba'), Buffer.from(im.data.buffer));
    fs.writeFileSync(path.join(dir, name + '.json'), JSON.stringify({ w: im.width, h: im.height }));
  };
  save(small, 'photo');

  const det = S.detectPage(cv, img);
  console.log('detect found', det.found, det.corners.map((c) => c.map(Math.round).join(',')).join(' | '));
  // A: no flattening
  const flatA = S.warpPage(cv, img, det.corners, 'a4', 0);
  save(S.applyFilter(cv, flatA, 'magic'), 'nofix-magic');
  // B: flattening with the model
  const t0 = Date.now();
  const wide = S.warpPage(cv, img, S.expandCorners(det.corners, 1.04), 'a4', 0);
  const input = S.modelInput(cv, wide);
  const sess = await ort.InferenceSession.create(path.resolve(process.argv[2]));
  const t1 = Date.now();
  const res = await sess.run({ [sess.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, S.UVDOC_H, S.UVDOC_W]) });
  const grid = res[sess.outputNames[0]].data;
  const t2 = Date.now();
  const flatB = S.applyGrid(cv, wide, grid, 1654, 2339);
  console.log(`model load ${t1 - t0}ms, model run ${t2 - t1}ms, remap ${Date.now() - t2}ms; outputs ${sess.outputNames}`);
  save(S.applyFilter(cv, flatB, 'magic'), 'flat-magic');
  [page, curled, photo, from, to, M].forEach((m) => m.delete());
}
const go = (cv) => run(cv).then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
if (cvm.Mat) go(cvm); else cvm.onRuntimeInitialized = () => go(cvm);
