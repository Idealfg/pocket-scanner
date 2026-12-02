// Sharp-shadow check (local only: needs test/real/slipshadow.* from test/make-shadow-slip.py).
// The paper inside the shadow must come out as white and grey as the lit paper, in every filter.
// Usage: node test/run-shadow.js [tuneJSON]   exit 1 when a filter leaves a patch.
const fs = require('fs'), path = require('path');
const cvm = require('../vendor/opencv.js');
require('../scan-core.js');
const S = globalThis.ScanCore;
if (process.argv[2]) S.TUNE = JSON.parse(process.argv[2]);
const base = path.join(__dirname, 'real', 'slipshadow');
const meta = JSON.parse(fs.readFileSync(base + '.json'));
const img = { width: meta.w, height: meta.h, data: new Uint8ClampedArray(fs.readFileSync(base + '.rgba')) };
const dir = path.join(__dirname, 'out', 'shadow'); fs.mkdirSync(dir, { recursive: true });
function run(cv) {
  const W = img.width, H = img.height;
  const flat = S.warpPage(cv, img, [[0, 0], [W, 0], [W, H], [0, H]], 'slip80', 0);
  let bad = 0;
  for (const f of ['magic', 'noshadow', 'gray', 'lighten']) {
    const r = S.applyFilter(cv, flat, f, flat.dpi);
    fs.writeFileSync(path.join(dir, f + '.rgba'), Buffer.from(r.data.buffer));
    fs.writeFileSync(path.join(dir, f + '.json'), JSON.stringify({ w: r.width, h: r.height }));
    // paper pixels = the brightest 60% in each block; compare inside (shadow) with outside (lit)
    const sx = r.width / W, sy = r.height / H, d = r.data;
    const stat = (x0, x1, y0, y1) => { const v = []; for (let y = Math.round(y0 * sy); y < y1 * sy; y += 2) for (let x = Math.round(x0 * sx); x < x1 * sx; x += 2) { const i = (y * r.width + x) * 4; v.push([d[i], d[i + 1], d[i + 2]]); }
      v.sort((a, b) => (b[0] + b[1] + b[2]) - (a[0] + a[1] + a[2])); const top = v.slice(0, Math.round(v.length * 0.6));
      const m = [0, 1, 2].map((c) => top.reduce((s, p) => s + p[c], 0) / top.length); return m; };
    const inS = stat(20, 200, 350, 720), lit = stat(330, 420, 350, 720), edge = stat(205, 240, 420, 700);
    const L = (m) => (m[0] + m[1] + m[2]) / 3, blue = (m) => m[2] - (m[0] + m[1]) / 2;
    const worst = Math.max(Math.abs(L(inS) - L(lit)), Math.abs(L(edge) - L(lit)), blue(inS), blue(edge));
    const ok = worst < 12;
    if (!ok) bad++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${f.padEnd(9)} shadow ${inS.map(Math.round)} edge ${edge.map(Math.round)} lit ${lit.map(Math.round)} worst ${worst.toFixed(1)}`);
  }
  process.exitCode = bad ? 1 : 0;
}
if (cvm.Mat) run(cvm); else cvm.onRuntimeInitialized = () => { run(cvm); };
