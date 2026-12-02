// Experiment: how much margin around the page does the flattening model need?
// Usage: node test/try-margins.js <UVDoc_grid.onnx> <node_modules> <photo.jpg-as-rgba-json-base>
const fs = require('fs'), path = require('path');
const ort = require(path.join(path.resolve(process.argv[3]), 'onnxruntime-node'));
const cvm = require('../vendor/opencv.js');
require('../scan-core.js');
const S = globalThis.ScanCore;
const base = process.argv[4];
const meta = JSON.parse(fs.readFileSync(base + '.json'));
const img = { width: meta.w, height: meta.h, data: new Uint8ClampedArray(fs.readFileSync(base + '.rgba')) };
const dir = path.join(__dirname, 'out', 'margins');
fs.mkdirSync(dir, { recursive: true });

async function run(cv) {
  const sess = await ort.InferenceSession.create(path.resolve(process.argv[2]));
  const det = S.detectPage(cv, img);
  for (const f of [1.06]) {
    const wide = S.warpPage(cv, img, S.expandCorners(det.corners, f), 'a4', 0);
    const input = S.modelInput(cv, wide);
    const res = await sess.run({ [sess.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, 720, 496]) });
    const g = res[sess.outputNames[0]].data;
    const n = 45 * 31;
    let mnx = 9, mxx = -9, mny = 9, mxy = -9;
    for (let i = 0; i < n; i++) { mnx = Math.min(mnx, g[i]); mxx = Math.max(mxx, g[i]); mny = Math.min(mny, g[n + i]); mxy = Math.max(mxy, g[n + i]); }
    console.log(`expand ${f}: grid x ${mnx.toFixed(3)}..${mxx.toFixed(3)}  y ${mny.toFixed(3)}..${mxy.toFixed(3)}  (page inside input would be about ±${(1 / f).toFixed(3)})`);
    const flat = S.trimToPage(cv, S.applyGrid(cv, wide, g, 1654, 2339));
    const out = S.applyFilter(cv, flat, 'magic');
    fs.writeFileSync(path.join(dir, `m${f}.rgba`), Buffer.from(out.data.buffer));
    fs.writeFileSync(path.join(dir, `m${f}.json`), JSON.stringify({ w: out.width, h: out.height }));
  }
}
const go = (cv) => run(cv).then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
if (cvm.Mat) go(cvm); else cvm.onRuntimeInitialized = () => go(cvm);
