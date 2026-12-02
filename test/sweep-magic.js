// Try Magic settings on FG's real slip and on the blurry synthetic page; writes PNG-ready raws per setting.
// Usage: node test/sweep-magic.js test/real/slip test/out/quality-src
const fs = require('fs'), path = require('path');
const cvm = require('../vendor/opencv.js');
require('../scan-core.js');
const S = globalThis.ScanCore;
const load = (b) => { const m = JSON.parse(fs.readFileSync(b + '.json')); return { width: m.w, height: m.h, data: new Uint8ClampedArray(fs.readFileSync(b + '.rgba')) }; };
const dir = path.join(__dirname, 'out', 'sweep');
fs.mkdirSync(dir, { recursive: true });
const SETTINGS = {
  v1: { amount: 1.4, radius: 1.8, curve: { lo: 0.32, hi: 0.82 } },
  g18: { amount: 0.8, radius: 1.2, curve: { mode: 'gamma', white: 0.92, gamma: 1.8 } },
  g15: { amount: 0.6, radius: 1.0, curve: { mode: 'gamma', white: 0.90, gamma: 1.5 }, neutral: false },
  final: {},
  g22: { amount: 1.0, radius: 1.4, curve: { mode: 'gamma', white: 0.94, gamma: 2.2 } },
  g18soft: { amount: 0.5, radius: 1.0, curve: { mode: 'gamma', white: 0.92, gamma: 1.8 } },
  g13: { amount: 0.5, radius: 1.0, curve: { mode: 'gamma', white: 0.90, gamma: 1.3 } },
  g15w88: { amount: 0.6, radius: 1.0, curve: { mode: 'gamma', white: 0.88, gamma: 1.5 } },
  g15ns: { amount: 0, radius: 1.0, curve: { mode: 'gamma', white: 0.90, gamma: 1.5 } },
  g15r08: { amount: 0.6, radius: 0.8, curve: { mode: 'gamma', white: 0.90, gamma: 1.5 } },
};
function run(cv) {
  const slip = load(process.argv[2]);
  const W = slip.width, H = slip.height;
  const flatSlip = S.warpPage(cv, slip, [[0, 0], [W, 0], [W, H], [0, H]], 'slip80', 0);
  const blur = load(process.argv[3]);
  for (const [name, t] of Object.entries(SETTINGS)) {
    S.TUNE = t;
    for (const [tag, im, dpi] of [['slip', flatSlip, flatSlip.dpi], ['blur', blur, 200]]) {
      const r = S.applyFilter(cv, im, 'magic', dpi);
      fs.writeFileSync(path.join(dir, `${tag}-${name}.rgba`), Buffer.from(r.data.buffer));
      fs.writeFileSync(path.join(dir, `${tag}-${name}.json`), JSON.stringify({ w: r.width, h: r.height }));
    }
  }
}
if (cvm.Mat) run(cvm); else cvm.onRuntimeInitialized = () => { run(cvm); process.exit(0); };
