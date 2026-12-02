// Real-photo filter test: FG's slip photo (test/real/slip-original.png, already cropped) through every filter.
// Usage: node test/run-real.js <raw-base>   (raw-base.rgba + raw-base.json made by test/png-to-raw.py)
// Writes test/out/real/<filter>.rgba/.json for test/score-real.py.
const fs = require('fs'), path = require('path');
const cvm = require('../vendor/opencv.js');
require('../scan-core.js');
const S = globalThis.ScanCore;
if (process.env.TUNE) S.TUNE = JSON.parse(process.env.TUNE);
const base = process.argv[2];
const meta = JSON.parse(fs.readFileSync(base + '.json'));
const img = { width: meta.w, height: meta.h, data: new Uint8ClampedArray(fs.readFileSync(base + '.rgba')) };
const dir = path.join(__dirname, 'out', 'real');
fs.mkdirSync(dir, { recursive: true });

function run(cv) {
  const W = img.width, H = img.height;
  const corners = [[0, 0], [W, 0], [W, H], [0, H]];
  // the slip is about 80 mm wide: use the slip size, as the app would
  const flat = S.warpPage(cv, img, corners, 'slip80', 0);
  for (const f of S.FILTERS) {
    const t = Date.now();
    const r = S.applyFilter(cv, flat, f, flat.dpi);
    fs.writeFileSync(path.join(dir, f + '.rgba'), Buffer.from(r.data.buffer));
    fs.writeFileSync(path.join(dir, f + '.json'), JSON.stringify({ w: r.width, h: r.height }));
    console.log(f, r.width + 'x' + r.height, 'dpi', Math.round(flat.dpi), Date.now() - t + 'ms');
  }
}
if (cvm.Mat) run(cvm); else cvm.onRuntimeInitialized = () => { run(cvm); process.exit(0); };
