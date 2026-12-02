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
let pending = null; // a page waiting for the flattening grid from the AI worker

/** Straighten the page (or one half of a book spread). Returns the page image and its size in points. */
function straighten(cv, p, img) {
  if (p.book) {
    const a4 = S.pageSize([[0, 0], [1, 0], [1, 1.4142], [0, 1.4142]], 'a4');
    const spread = S.warpSpread(cv, img, p.flatten ? S.expandCorners(p.corners, 1.03) : p.corners);
    const spine = p.book.spine || S.findSpine(cv, spread);
    const gap = Math.round(spread.width * 0.012); // leave out the dark fold itself
    const [x0, x1] = p.book.side === 'L' ? [0, spine - gap] : [spine + gap, spread.width];
    return { page: S.cropScale(cv, spread, x0, x1, a4.px[0], a4.px[1]), pt: a4.pt, spine };
  }
  const size = S.pageSize(p.corners, p.size);
  const page = S.warpPage(cv, img, p.flatten ? S.expandCorners(p.corners, 1.06) : p.corners, p.size, 0);
  return { page, pt: size.pt, spine: null };
}

function finish(cv, page, p, pt, spine) {
  const base = S.rotateImage(cv, page, p.rotation || 0);
  const ptOut = (p.rotation || 0) % 180 ? [pt[1], pt[0]] : pt;
  return { base, pt: ptOut, spine };
}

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
      case 'build': {
        // Photo -> straight page. With flattening and no grid yet, hand back the AI model input.
        const p = e.data;
        const { page, pt, spine } = straighten(cv, p, asImg(p.img));
        if (p.flatten && !p.grid) {
          pending = { page, p, pt, spine };
          const input = S.modelInput(cv, page);
          transfer.push(input.buffer);
          result = { needGrid: true, input };
          break;
        }
        const flat = p.flatten ? S.trimToPage(cv, S.applyGrid(cv, page, p.grid, page.width, page.height)) : page;
        const r = finish(cv, flat, p, pt, spine);
        result = { base: send(r.base), pt: r.pt, spine: r.spine };
        break;
      }
      case 'buildFinish': {
        if (!pending) throw new Error('Nothing to flatten');
        const { page, p, pt, spine } = pending; pending = null;
        const flat = S.trimToPage(cv, S.applyGrid(cv, page, e.data.grid, page.width, page.height));
        const r = finish(cv, flat, p, pt, spine);
        result = { base: send(r.base), pt: r.pt, spine: r.spine };
        break;
      }
      case 'develop': {
        // Straight page -> optional clean-up -> filter.
        let img = asImg(e.data.img), cleaned = null, counts = null;
        if (e.data.clean) {
          const c = S.cleanPage(cv, img, e.data.clean);
          img = cleaned = c.img; counts = c.counts;
        }
        const out = S.applyFilter(cv, img, e.data.filter);
        result = { out: send(out), counts, cleaned: cleaned ? { width: cleaned.width, height: cleaned.height, data: new Uint8ClampedArray(cleaned.data) } : null };
        if (result.cleaned) transfer.push(result.cleaned.data.buffer);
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
