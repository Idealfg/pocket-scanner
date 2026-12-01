/* Pocket Scanner – background worker: loads OpenCV once, then runs scan jobs off the main thread. */
importScripts('vendor/opencv.js', 'scan-core.js');

// This OpenCV build gives a "thenable" module (it has a .then method). Passing it to
// resolve() or await makes the promise wait forever, so resolve with a wrapper object.
const ready = new Promise((resolve) => {
  const m = self.cv;
  if (m && m.Mat) resolve({ cv: m });
  else m.onRuntimeInitialized = () => resolve({ cv: m });
});

const S = self.ScanCore;
const asImg = (o) => ({ width: o.width, height: o.height, data: new Uint8ClampedArray(o.data) });

self.onmessage = async (e) => {
  const { id, op } = e.data;
  try {
    const { cv } = await ready;
    let result, transfer = [];
    const send = (img) => { transfer.push(img.data.buffer); return img; };
    switch (op) {
      case 'warmup':
        result = true;
        break;
      case 'detect':
        result = S.detectPage(cv, asImg(e.data.img));
        break;
      case 'process': {
        // Straighten, then apply the filter. Returns the straight page (base) and the filtered page.
        const base = S.warpPage(cv, asImg(e.data.img), e.data.corners, e.data.size, e.data.rotation);
        const out = S.applyFilter(cv, base, e.data.filter);
        result = { base: send(base), out: send(out), pt: S.pageSize(e.data.corners, e.data.size).pt };
        break;
      }
      case 'filter':
        result = send(S.applyFilter(cv, asImg(e.data.img), e.data.filter));
        break;
      case 'previews': {
        const small = S.shrink(cv, asImg(e.data.img), e.data.width);
        result = {};
        for (const f of S.FILTERS) result[f] = send(S.applyFilter(cv, small, f));
        break;
      }
      default:
        throw new Error('Unknown job: ' + op);
    }
    self.postMessage({ id, ok: true, result }, transfer);
  } catch (err) {
    self.postMessage({ id, ok: false, error: String((err && err.message) || err) });
  }
};
