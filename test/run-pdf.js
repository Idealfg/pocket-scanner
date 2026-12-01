// Node test: scan the wood photo, make a 2-page PDF (colour JPEG page + 1-bit B&W page).
const fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
const cvm = require('../vendor/opencv.js');
const PDFLib = require('../vendor/pdf-lib.min.js');
require('../scan-core.js'); require('../pdf-build.js');
const S = globalThis.ScanCore, P = globalThis.PdfBuild;
const dir = path.join(__dirname, 'out');
async function run(cv) {
  // photo from run-core.js is a PNG thumbnail; rebuild a full one by reading run-core's generator is heavy,
  // so reuse the 700px photo upscaled: good enough to test PDF assembly.
  execFileSync('python3', ['-I', '-c', `
from PIL import Image
im=Image.open('${dir}/wood-photo.png').convert('RGBA').resize((2250,3000))
open('${dir}/p.raw','wb').write(im.tobytes())`]);
  const img = { width: 2250, height: 3000, data: new Uint8ClampedArray(fs.readFileSync(path.join(dir, 'p.raw'))) };
  const det = S.detectPage(cv, img);
  const flat = S.warpPage(cv, img, det.corners, 'a4', 0);
  const magic = S.applyFilter(cv, flat, 'magic');
  const bw = S.applyFilter(cv, flat, 'bw');
  fs.writeFileSync(path.join(dir, 'm.raw'), Buffer.from(magic.data.buffer));
  execFileSync('python3', ['-I', '-c', `
from PIL import Image
Image.frombytes('RGBA',(${magic.width},${magic.height}),open('${dir}/m.raw','rb').read()).convert('RGB').save('${dir}/m.jpg',quality=80)`]);
  const { pt } = S.pageSize(det.corners, 'a4');
  const bytes = await P.buildPdf(PDFLib, [
    { kind: 'jpeg', bytes: fs.readFileSync(path.join(dir, 'm.jpg')), wPt: pt[0], hPt: pt[1] },
    { kind: 'bw', rgba: bw.data, width: bw.width, height: bw.height, wPt: pt[0], hPt: pt[1] },
  ], { title: 'Test scan' });
  fs.writeFileSync(path.join(dir, 'test.pdf'), bytes);
  for (const f of ['p.raw', 'm.raw', 'm.jpg']) fs.unlinkSync(path.join(dir, f));
  console.log('pdf bytes', bytes.length);
}
const go = (cv) => run(cv).then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
if (cvm.Mat) go(cvm); else cvm.onRuntimeInitialized = () => go(cvm);
