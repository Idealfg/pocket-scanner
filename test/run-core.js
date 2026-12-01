// Node test: builds fake phone photos, runs the scan pipeline, writes raw RGBA files.
const fs = require('fs'), path = require('path');
const cvm = require('../vendor/opencv.js');
require('../scan-core.js');
const S = globalThis.ScanCore;
const out = (n) => path.join(__dirname, 'out', n);
const save = (img, name) => { fs.writeFileSync(out(name + '.rgba'), Buffer.from(img.data.buffer)); fs.writeFileSync(out(name + '.json'), JSON.stringify({ w: img.width, h: img.height })); };

function makePage(cv) {
  const p = new cv.Mat(2339, 1654, cv.CV_8UC4, new cv.Scalar(250, 248, 242, 255));
  cv.rectangle(p, new cv.Point(120, 120), new cv.Point(1534, 260), new cv.Scalar(30, 60, 140, 255), -1);
  cv.putText(p, 'INVOICE 2026-117', new cv.Point(160, 220), cv.FONT_HERSHEY_SIMPLEX, 2.6, new cv.Scalar(255, 255, 255, 255), 6);
  cv.circle(p, new cv.Point(1380, 420), 90, new cv.Scalar(200, 40, 40, 255), -1);
  for (let i = 0; i < 38; i++) {
    const y = 420 + i * 48;
    if (y > 2200) break;
    cv.putText(p, `Line ${i + 1}: The quick brown fox jumps over the lazy dog ${1000 + i * 7}`, new cv.Point(130, y), cv.FONT_HERSHEY_SIMPLEX, 1.05, new cv.Scalar(25, 25, 25, 255), 2);
  }
  return p;
}

function makePhoto(cv, page, bgColor, quad, noise) {
  const W = 2250, H = 3000;
  const photo = new cv.Mat(H, W, cv.CV_8UC4, new cv.Scalar(...bgColor, 255));
  // table texture: stripes + noise
  const d = photo.data;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4, t = Math.sin(y / 9 + Math.sin(x / 140) * 3) * noise;
    d[i] = Math.max(0, Math.min(255, d[i] + t)); d[i + 1] = Math.max(0, Math.min(255, d[i + 1] + t * 0.8)); d[i + 2] = Math.max(0, Math.min(255, d[i + 2] + t * 0.6));
  }
  const from = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, 1654, 0, 1654, 2339, 0, 2339]);
  const to = cv.matFromArray(4, 1, cv.CV_32FC2, quad.flat());
  const M = cv.getPerspectiveTransform(from, to);
  cv.warpPerspective(page, photo, M, new cv.Size(W, H), cv.INTER_LINEAR, cv.BORDER_TRANSPARENT, new cv.Scalar());
  // shadow: darker towards the left and a soft blob (a hand/phone shadow)
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4;
    let f = 0.55 + 0.45 * (x / W);
    const r = Math.hypot(x - 1500, y - 2200); f *= 1 - 0.35 * Math.exp(-(r * r) / (2 * 380 * 380));
    d[i] *= f; d[i + 1] *= f; d[i + 2] *= f * 0.96;
    const n = (Math.random() - 0.5) * 10; d[i] += n; d[i + 1] += n; d[i + 2] += n;
  }
  free(from, to, M);
  return photo;
}
function free(...m) { m.forEach((x) => x.delete()); }
const toImg = (m) => ({ width: m.cols, height: m.rows, data: new Uint8ClampedArray(m.data) });

function run(cv) {
  const page = makePage(cv);
  const cases = [
    { name: 'wood', bg: [120, 80, 50], noise: 18, quad: [[380, 420], [1880, 350], [1990, 2700], [260, 2620]] },
    { name: 'lightgrey', bg: [205, 205, 200], noise: 6, quad: [[300, 500], [1850, 600], [1800, 2750], [420, 2650]] },
    { name: 'offframe', bg: [90, 90, 95], noise: 10, quad: [[-120, 300], [2400, 250], [2450, 3300], [-100, 3350]] },
  ];
  for (const c of cases) {
    const photo = makePhoto(cv, page, c.bg, c.quad, c.noise);
    const img = toImg(photo); photo.delete();
    save(img, c.name + '-photo');
    let t = Date.now();
    const det = S.detectPage(cv, img);
    const errs = det.corners.map((p, i) => Math.round(Math.hypot(p[0] - c.quad[i][0], p[1] - c.quad[i][1])));
    console.log(`${c.name}: found=${det.found} via=${det.source} cornerError(px)=${errs.join(',')} detectMs=${Date.now() - t}`);
    t = Date.now();
    const flat = S.warpPage(cv, img, det.corners, 'a4', 0);
    console.log(`  warp ${flat.width}x${flat.height} ${Date.now() - t}ms`);
    if (c.name !== 'wood') continue;
    for (const f of S.FILTERS) {
      t = Date.now();
      const r = S.applyFilter(cv, flat, f);
      console.log(`  filter ${f} ${Date.now() - t}ms`);
      save(r, `wood-${f}`);
    }
    const th = S.shrink(cv, flat, 160);
    for (const f of S.FILTERS) S.applyFilter(cv, th, f); // thumbnails must not crash at tiny size
    console.log('  thumbnails ok', th.width, th.height);
  }
  page.delete();
}
if (cvm.Mat) run(cvm); else cvm.onRuntimeInitialized = () => { run(cvm); process.exit(0); };
