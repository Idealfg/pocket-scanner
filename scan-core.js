/* Pocket Scanner – image pipeline (runs in a Web Worker and in Node tests).
 * Every function takes the OpenCV.js module `cv` as its first argument.
 * All cv.Mat objects are freed with .delete() before returning.
 */
(function (root) {
  'use strict';

  // Output resolution: 200 dots per inch.
  const DPI = 200;
  // Standard sizes, short side x long side. The page turns landscape when the photo shows it wider than tall.
  const mm = (a, b) => ({ wIn: a / 25.4, hIn: b / 25.4 });
  const PAGE_SIZES = {
    a4: mm(210, 297),
    letter: { wIn: 8.5, hIn: 11 },
    legal: { wIn: 8.5, hIn: 14 },
    a5: mm(148, 210),
    a6: mm(105, 148),
    id: mm(53.98, 85.6),     // ID-1 card: SA smart ID, driver's licence card, bank cards
    passport: mm(88, 125),   // ID-3: passport page, green ID book page
    card: mm(50, 90),        // business card (South African size)
  };
  // Till slips: a standard paper width; the length is measured from the photo.
  const SLIP_WIDTHS_MM = { slip80: 80, slip58: 58 };
  const FILTERS = ['original', 'magic', 'noshadow', 'lighten', 'gray', 'bw'];

  const odd = (n) => { n = Math.max(3, Math.round(n)); return n % 2 ? n : n + 1; };
  const clamp = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

  /** Free every Mat/MatVector passed in. */
  function free(...mats) { for (const m of mats) if (m && !m.isDeleted()) m.delete(); }

  /** Order 4 points as top-left, top-right, bottom-right, bottom-left. */
  function orderCorners(pts) {
    const cx = pts.reduce((s, p) => s + p[0], 0) / 4;
    const cy = pts.reduce((s, p) => s + p[1], 0) / 4;
    // Sort by angle around the centre, starting from top-left.
    const sorted = pts.slice().sort((a, b) =>
      Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
    // atan2 order: from -PI (left) going clockwise in screen coords => TL, TR, BR, BL-ish.
    let tl = 0, best = Infinity;
    sorted.forEach((p, i) => { const s = p[0] + p[1]; if (s < best) { best = s; tl = i; } });
    return [0, 1, 2, 3].map((k) => sorted[(tl + k) % 4]);
  }

  function polyArea(p) {
    let a = 0;
    for (let i = 0; i < p.length; i++) {
      const j = (i + 1) % p.length;
      a += p[i][0] * p[j][1] - p[j][0] * p[i][1];
    }
    return Math.abs(a) / 2;
  }

  function anglesOk(q) {
    for (let i = 0; i < 4; i++) {
      const a = q[(i + 3) % 4], b = q[i], c = q[(i + 1) % 4];
      const v1 = [a[0] - b[0], a[1] - b[1]], v2 = [c[0] - b[0], c[1] - b[1]];
      const cos = (v1[0] * v2[0] + v1[1] * v2[1]) / (Math.hypot(...v1) * Math.hypot(...v2) + 1e-9);
      const deg = (Math.acos(Math.max(-1, Math.min(1, cos))) * 180) / Math.PI;
      if (deg < 50 || deg > 130) return false;
    }
    return true;
  }

  /** Look for 4-corner shapes in a binary image and add them to `cands`. */
  /** Share of each side that runs along a real edge; returns the weakest side's share. */
  function edgeSupport(support, W, quad) {
    const d = support.data;
    let worst = 1;
    for (let i = 0; i < 4; i++) {
      const a = quad[i], b = quad[(i + 1) % 4];
      let hit = 0, n = 0;
      for (let k = 0; k < 48; k++) {
        const t = 0.06 + (0.88 * k) / 47;
        const x = Math.round(a[0] + (b[0] - a[0]) * t), y = Math.round(a[1] + (b[1] - a[1]) * t);
        if (x < 0 || y < 0 || x >= W || y >= support.rows) continue;
        n++; if (d[y * W + x]) hit++;
      }
      worst = Math.min(worst, n ? hit / n : 0);
    }
    return worst;
  }

  function collectQuads(cv, bin, W, H, cands, source, support) {
    const imgArea = W * H;
    const contours = new cv.MatVector();
    const hier = new cv.Mat();
    cv.findContours(bin, contours, hier, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);
    for (let i = 0; i < contours.size(); i++) {
      const c = contours.get(i);
      const area = cv.contourArea(c);
      if (area < 0.08 * imgArea) { c.delete(); continue; }
      const hull = new cv.Mat();
      cv.convexHull(c, hull, false, true);
      const peri = cv.arcLength(hull, true);
      let quad = null;
      for (const eps of [0.015, 0.02, 0.03, 0.045, 0.06]) {
        const approx = new cv.Mat();
        cv.approxPolyDP(hull, approx, eps * peri, true);
        if (approx.rows === 4) {
          const d = approx.data32S;
          quad = [[d[0], d[1]], [d[2], d[3]], [d[4], d[5]], [d[6], d[7]]];
        }
        approx.delete();
        if (quad) break;
      }
      const hullArea = cv.contourArea(hull);
      free(c, hull);
      if (!quad) continue;
      quad = orderCorners(quad);
      const qa = polyArea(quad);
      if (qa > 0.985 * imgArea) continue; // the whole frame, not a page
      const fill = Math.min(hullArea, qa) / Math.max(hullArea, qa);
      if (fill < 0.85 || !anglesOk(quad)) continue;
      // Pages that touch the photo border on 3+ sides are likely the frame itself.
      const m = 2;
      const touches = [quad.some((p) => p[0] <= m), quad.some((p) => p[1] <= m),
        quad.some((p) => p[0] >= W - 1 - m), quad.some((p) => p[1] >= H - 1 - m)].filter(Boolean).length;
      const sup = edgeSupport(support, W, quad);
      if (sup < 0.55) continue;
      const score = (qa / imgArea) * fill * sup * sup * (touches >= 3 ? 0.5 : 1);
      cands.push({ quad, score, source, sup });
    }
    free(contours, hier);
  }

  /**
   * Find the page in an RGBA image (ImageData-like: {data,width,height}).
   * Returns { corners: [[x,y] x4] (TL,TR,BR,BL) in the input's pixel units, found }.
   */
  function detectPage(cv, img) {
    const src = cv.matFromImageData(img);
    const W0 = src.cols, H0 = src.rows;
    // Work on a small copy: fast and less noisy.
    const s = Math.min(1, 640 / Math.max(W0, H0));
    const small = new cv.Mat();
    cv.resize(src, small, new cv.Size(Math.round(W0 * s), Math.round(H0 * s)), 0, 0, cv.INTER_AREA);
    src.delete();
    const W = small.cols, H = small.rows;
    const cands = [];
    const gray = new cv.Mat(), blur = new cv.Mat(), edges = new cv.Mat(), tmp = new cv.Mat();
    const k3 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3));
    const k9 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(9, 9));
    cv.cvtColor(small, gray, cv.COLOR_RGBA2GRAY);
    cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0);

    // Edge map used to check each candidate's sides (wide, so slightly-off lines still count).
    const support = new cv.Mat();
    cv.Canny(blur, edges, 30, 90);
    const k5 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5));
    cv.dilate(edges, support, k5, new cv.Point(-1, -1), 1);
    k5.delete();

    // A: edge lines at three strengths.
    for (const [lo, hi] of [[20, 60], [40, 120], [75, 200]]) {
      cv.Canny(blur, edges, lo, hi);
      cv.dilate(edges, tmp, k3, new cv.Point(-1, -1), 1);
      collectQuads(cv, tmp, W, H, cands, 'canny' + hi, support);
    }
    // B: bright paper against a darker background (and the reverse).
    cv.threshold(blur, tmp, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
    cv.morphologyEx(tmp, edges, cv.MORPH_CLOSE, k9);
    collectQuads(cv, edges, W, H, cands, 'otsu', support);
    cv.bitwise_not(edges, tmp);
    collectQuads(cv, tmp, W, H, cands, 'otsu-inv', support);
    // C: grey paper on a coloured table: use colour strength (saturation).
    const rgb = new cv.Mat(), hsv = new cv.Mat(), ch = new cv.MatVector();
    cv.cvtColor(small, rgb, cv.COLOR_RGBA2RGB);
    cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV);
    cv.split(hsv, ch);
    const sat = ch.get(1);
    cv.GaussianBlur(sat, tmp, new cv.Size(5, 5), 0);
    cv.Canny(tmp, edges, 30, 90);
    cv.dilate(edges, tmp, k3, new cv.Point(-1, -1), 1);
    collectQuads(cv, tmp, W, H, cands, 'sat', support);
    free(sat, ch, rgb, hsv, gray, blur, edges, tmp, k3, k9, small, support);

    cands.sort((a, b) => b.score - a.score);
    if (!cands.length) {
      // No page found: assume the page fills the photo. The user can drag the corners.
      return { found: false, corners: [[0, 0], [W0, 0], [W0, H0], [0, H0]] };
    }
    const best = cands[0];
    return {
      found: true,
      source: best.source,
      corners: best.quad.map(([x, y]) => [Math.min(W0, Math.max(0, x / s)), Math.min(H0, Math.max(0, y / s))]),
    };
  }

  /** Work out the output page size in pixels and in PDF points (1/72 inch). */
  function pageSize(corners, mode) {
    if (typeof mode === 'string' && mode.startsWith('fixed:')) {
      const [w, h] = mode.slice(6).split('x').map(Number);
      return { px: [w, h], pt: [(w * 72) / DPI, (h * 72) / DPI] };
    }
    const [tl, tr, br, bl] = corners;
    const w = (dist(tl, tr) + dist(bl, br)) / 2;
    const h = (dist(tl, bl) + dist(tr, br)) / 2;
    const landscape = w > h * 1.05;
    let wIn, hIn;
    if (PAGE_SIZES[mode]) {
      ({ wIn, hIn } = PAGE_SIZES[mode]);
      if (landscape) [wIn, hIn] = [hIn, wIn];
    } else if (SLIP_WIDTHS_MM[mode]) {
      // slip: the standard width, and the length in the same proportion as the photo shows
      const short = SLIP_WIDTHS_MM[mode] / 25.4, long = (short * Math.max(w, h)) / Math.max(1, Math.min(w, h));
      [wIn, hIn] = landscape ? [long, short] : [short, long];
    } else {
      // "auto": keep the measured proportions, long side as long as A4.
      const long = PAGE_SIZES.a4.hIn;
      if (w >= h) { wIn = long; hIn = (long * h) / w; } else { hIn = long; wIn = (long * w) / h; }
    }
    // Small documents (cards, slips) get more dots per inch, so the long side has at least 1600 pixels.
    const dpi = Math.min(400, Math.max(DPI, 1600 / Math.max(wIn, hIn)));
    return { px: [Math.round(wIn * dpi), Math.round(hIn * dpi)], pt: [wIn * 72, hIn * 72], dpi };
  }

  /** A size to suggest from the page's shape: long and thin = slip, card-shaped = ID card. */
  function suggestSize(corners) {
    const [tl, tr, br, bl] = corners;
    const w = (dist(tl, tr) + dist(bl, br)) / 2, h = (dist(tl, bl) + dist(tr, br)) / 2;
    const r = Math.max(w, h) / Math.max(1, Math.min(w, h));
    if (r >= 2.0) return 'slip80';
    if (r >= 1.54 && r <= 1.64) return 'id';
    return null;
  }

  /** Rotate a Mat in place by 0/90/180/270 degrees clockwise. Returns a new Mat. */
  function rotateMat(cv, m, deg) {
    const out = new cv.Mat();
    const d = ((deg % 360) + 360) % 360;
    if (d === 90) cv.rotate(m, out, cv.ROTATE_90_CLOCKWISE);
    else if (d === 180) cv.rotate(m, out, cv.ROTATE_180);
    else if (d === 270) cv.rotate(m, out, cv.ROTATE_90_COUNTERCLOCKWISE);
    else m.copyTo(out);
    return out;
  }

  /** Straighten the page: pull the 4 corners out to a flat rectangle. Returns RGBA ImageData-like. */
  function warpPage(cv, img, corners, sizeMode, rotation) {
    const src = cv.matFromImageData(img);
    const { px, dpi } = pageSize(corners, sizeMode);
    const [w, h] = px;
    const from = cv.matFromArray(4, 1, cv.CV_32FC2, corners.flat());
    // Trim a hair (0.5%) off every side so no table shows at the page edge.
    const mx = w * 0.005, my = h * 0.005;
    const to = cv.matFromArray(4, 1, cv.CV_32FC2, [-mx, -my, w + mx, -my, w + mx, h + my, -mx, h + my]);
    const M = cv.getPerspectiveTransform(from, to);
    const out = new cv.Mat();
    cv.warpPerspective(src, out, M, new cv.Size(w, h), cv.INTER_CUBIC, cv.BORDER_REPLICATE, new cv.Scalar());
    const rot = rotateMat(cv, out, rotation || 0);
    const res = toImage(rot);
    res.dpi = dpi;
    free(src, from, to, M, out, rot);
    return res;
  }

  // ---------- Curved-page flattening (UVDoc model; the model itself runs in ml-worker.js) ----------
  const UVDOC_W = 496, UVDOC_H = 720, GRID_W = 31, GRID_H = 45;

  /** Grow the 4 corners outward from their centre, so a bulging page edge stays inside the crop. */
  function expandCorners(corners, f) {
    const cx = corners.reduce((s, p) => s + p[0], 0) / 4, cy = corners.reduce((s, p) => s + p[1], 0) / 4;
    return corners.map(([x, y]) => [cx + (x - cx) * f, cy + (y - cy) * f]);
  }

  /** Model input: the page shrunk to 496 x 720, RGB, values 0..1, channel by channel (CHW). */
  function modelInput(cv, img) {
    const m = cv.matFromImageData(img), s = new cv.Mat();
    cv.resize(m, s, new cv.Size(UVDOC_W, UVDOC_H), 0, 0, cv.INTER_AREA);
    const d = s.data, n = UVDOC_W * UVDOC_H, out = new Float32Array(3 * n);
    for (let i = 0; i < n; i++) {
      out[i] = d[i * 4] / 255; out[n + i] = d[i * 4 + 1] / 255; out[2 * n + i] = d[i * 4 + 2] / 255;
    }
    free(m, s);
    return out;
  }

  /**
   * Bend the page flat with the model's grid (2 x 45 x 31, values -1..1 = where each output point
   * comes from in the input). The grid is scaled up to the full output size, so the page keeps
   * its full sharpness.
   */
  function applyGrid(cv, img, grid, outW, outH) {
    const src = cv.matFromImageData(img);
    const n = GRID_W * GRID_H;
    const gx = cv.matFromArray(GRID_H, GRID_W, cv.CV_32F, Array.from(grid.subarray(0, n)));
    const gy = cv.matFromArray(GRID_H, GRID_W, cv.CV_32F, Array.from(grid.subarray(n, 2 * n)));
    const mx = new cv.Mat(), my = new cv.Mat(), out = new cv.Mat();
    cv.resize(gx, mx, new cv.Size(outW, outH), 0, 0, cv.INTER_LINEAR);
    cv.resize(gy, my, new cv.Size(outW, outH), 0, 0, cv.INTER_LINEAR);
    const ax = (img.width - 1) / 2, ay = (img.height - 1) / 2;
    const dx = mx.data32F, dy = my.data32F;
    for (let i = 0; i < dx.length; i++) { dx[i] = (dx[i] + 1) * ax; dy[i] = (dy[i] + 1) * ay; }
    cv.remap(src, out, mx, my, cv.INTER_CUBIC, cv.BORDER_REPLICATE, new cv.Scalar());
    const res = toImage(out);
    free(src, gx, gy, mx, my, out);
    return res;
  }

  /**
   * After flattening, a thin strip of table can remain at the edges. Look for the page once more
   * and trim to it, but only when a clear page fills most of the picture.
   */
  function trimToPage(cv, img) {
    const det = detectPage(cv, img);
    if (!det.found) return img;
    const area = polyArea(det.corners) / (img.width * img.height);
    if (area < 0.8 || area > 0.995) return img;
    return warpPage(cv, img, det.corners, 'fixed:' + img.width + 'x' + img.height, 0);
  }

  function rotateImage(cv, img, deg) {
    if (!(deg % 360)) return img;
    const m = cv.matFromImageData(img), r = rotateMat(cv, m, deg);
    const res = toImage(r);
    free(m, r);
    return res;
  }

  // ---------- Book mode: two facing pages in one photo ----------

  /** Straighten a two-page spread to two A4 pages side by side. */
  function warpSpread(cv, img, corners) {
    const src = cv.matFromImageData(img);
    const w = Math.round(PAGE_SIZES.a4.wIn * DPI) * 2, h = Math.round(PAGE_SIZES.a4.hIn * DPI);
    const from = cv.matFromArray(4, 1, cv.CV_32FC2, corners.flat());
    const to = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, w, 0, w, h, 0, h]);
    const M = cv.getPerspectiveTransform(from, to), out = new cv.Mat();
    cv.warpPerspective(src, out, M, new cv.Size(w, h), cv.INTER_CUBIC, cv.BORDER_REPLICATE, new cv.Scalar());
    const res = toImage(out);
    free(src, from, to, M, out);
    return res;
  }

  /**
   * Find the spine (the fold between the pages): the darkest, longest vertical band near the
   * middle. Returns its x position, or the middle when nothing stands out.
   */
  function findSpine(cv, img) {
    const W = img.width, H = img.height, d = img.data;
    const cols = new Float32Array(W);
    const y0 = Math.round(H * 0.15), y1 = Math.round(H * 0.85);
    for (let y = y0; y < y1; y += 2) {
      for (let x = 0; x < W; x++) { const i = (y * W + x) * 4; cols[x] += d[i] * 0.3 + d[i + 1] * 0.59 + d[i + 2] * 0.11; }
    }
    const k = Math.max(3, Math.round(W / 300)); // smooth away single text columns
    const sm = new Float32Array(W);
    for (let x = 0; x < W; x++) {
      let s = 0, n = 0;
      for (let j = -k; j <= k; j++) { const xx = x + j; if (xx >= 0 && xx < W) { s += cols[xx]; n++; } }
      sm[x] = s / n;
    }
    const a = Math.round(W * 0.38), b = Math.round(W * 0.62);
    let best = Math.round(W / 2), bestV = Infinity, mean = 0;
    for (let x = a; x < b; x++) { mean += sm[x]; if (sm[x] < bestV) { bestV = sm[x]; best = x; } }
    mean /= (b - a);
    return bestV < mean * 0.93 ? best : Math.round(W / 2); // a clear dark fold, else the middle
  }

  /** Cut columns x0..x1 out of an image and scale them to outW x outH. */
  function cropScale(cv, img, x0, x1, outW, outH) {
    const m = cv.matFromImageData(img);
    const roi = m.roi(new cv.Rect(x0, 0, Math.max(1, x1 - x0), img.height));
    const out = new cv.Mat();
    cv.resize(roi, out, new cv.Size(outW, outH), 0, 0, cv.INTER_CUBIC);
    const res = toImage(out);
    free(roi, m, out);
    return res;
  }

  // ---------- Clean-up: pen marks, fingers, stains, eraser ----------

  /**
   * Keep the coloured marks that look like pen: lines and scribbles. Drop big solid printed shapes
   * (coloured headings, logos): those are both thick (far from their own edge) and large.
   */
  function penOnly(cv, mask, scale) {
    const k3 = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3));
    cv.morphologyEx(mask, mask, cv.MORPH_OPEN, k3); // drop single-pixel noise
    k3.delete();
    const labels = new cv.Mat(), stats = new cv.Mat(), cents = new cv.Mat(), dist = new cv.Mat();
    const n = cv.connectedComponentsWithStats(mask, labels, stats, cents, 8, cv.CV_32S);
    cv.distanceTransform(mask, dist, cv.DIST_L2, 3);
    const maxD = new Float32Array(n), L = labels.data32S, D = dist.data32F;
    for (let i = 0; i < L.length; i++) if (L[i] && D[i] > maxD[L[i]]) maxD[L[i]] = D[i];
    const big = mask.rows * mask.cols * 0.004;
    const keep = new Uint8Array(n);
    for (let i = 1; i < n; i++) {
      const area = stats.intAt(i, 4);
      const thick = maxD[i] > 7 * scale;
      keep[i] = thick && area > big ? 0 : 1;
    }
    const out = new cv.Mat(mask.rows, mask.cols, cv.CV_8UC1, new cv.Scalar(0)), o = out.data;
    for (let i = 0; i < L.length; i++) if (keep[L[i]] && L[i]) o[i] = 255;
    free(labels, stats, cents, dist, mask);
    return out;
  }

  function grow(cv, mask, r) {
    if (r < 1) return;
    const k = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(2 * r + 1, 2 * r + 1));
    cv.dilate(mask, mask, k);
    k.delete();
  }

  /**
   * Remove marks that are not part of the printed page, and fill them with the paper colour.
   * opts: { blue, red, fingers: booleans,
   *         boxes: [{ kind: 'handwriting'|'signature'|'finger'|'stain', box: [x1,y1,x2,y2], on }],
   *         strokes: [{ r, pts: [[x,y], ...] }] }   (all in page pixels)
   * Returns { img, counts: { blue, red, fingers } }.
   */
  function cleanPage(cv, img, opts) {
    const scale = (opts.dpi || 200) / 200; // 1.0 at 200 dots per inch
    const W = img.width, H = img.height;
    const m = cv.matFromImageData(img);
    const norm = removeShadow(cv, m, scale);
    const fill = new cv.Mat(H, W, cv.CV_8UC1, new cv.Scalar(0)); // 255 = replace with paper
    const counts = { blue: 0, red: 0, fingers: 0 };
    const rgb = new cv.Mat(), hsv = new cv.Mat();
    cv.cvtColor(norm, rgb, cv.COLOR_RGBA2RGB);
    cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV);
    const range = (lo, hi) => {
      const out = new cv.Mat();
      const l = new cv.Mat(H, W, cv.CV_8UC3, new cv.Scalar(...lo)), h = new cv.Mat(H, W, cv.CV_8UC3, new cv.Scalar(...hi));
      cv.inRange(hsv, l, h, out);
      free(l, h);
      return out;
    };
    const pen = new cv.Mat(H, W, cv.CV_8UC1, new cv.Scalar(0)); // pen pixels: print under them is protected
    const addPen = (mask, key) => {
      const p = penOnly(cv, mask, scale);
      grow(cv, p, Math.round(2 * scale) + 1);
      counts[key] = cv.countNonZero(p);
      cv.bitwise_or(pen, p, pen);
      p.delete();
    };
    // Pen colours (OpenCV hue runs 0..180): blue ink about 95..135, red ink near 0 or 180.
    if (opts.blue) addPen(range([95, 60, 0], [135, 255, 250]), 'blue');
    if (opts.red) {
      const r1 = range([0, 70, 0], [10, 255, 250]), r2 = range([160, 70, 0], [180, 255, 250]);
      cv.bitwise_or(r1, r2, r1); r2.delete();
      addPen(r1, 'red');
    }
    // Fingers: skin colour (YCrCb) in blobs that touch the page edge.
    if (opts.fingers) {
      const ycc = new cv.Mat(), skin = new cv.Mat(), mRgb = new cv.Mat();
      cv.cvtColor(m, mRgb, cv.COLOR_RGBA2RGB);
      cv.cvtColor(mRgb, ycc, cv.COLOR_RGB2YCrCb);
      const l = new cv.Mat(H, W, cv.CV_8UC3, new cv.Scalar(40, 136, 77)), h = new cv.Mat(H, W, cv.CV_8UC3, new cv.Scalar(255, 180, 130));
      cv.inRange(ycc, l, h, skin);
      const k = cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(odd(9 * scale), odd(9 * scale)));
      cv.morphologyEx(skin, skin, cv.MORPH_OPEN, k);
      cv.morphologyEx(skin, skin, cv.MORPH_CLOSE, k);
      const labels = new cv.Mat(), stats = new cv.Mat(), cents = new cv.Mat();
      const n = cv.connectedComponentsWithStats(skin, labels, stats, cents, 8, cv.CV_32S);
      const band = Math.round(Math.min(W, H) * 0.025), minArea = W * H * 0.0015;
      const keep = new Uint8Array(n);
      for (let i = 1; i < n; i++) {
        const x = stats.intAt(i, 0), y = stats.intAt(i, 1), w = stats.intAt(i, 2), hh = stats.intAt(i, 3), a = stats.intAt(i, 4);
        const touches = x <= band || y <= band || x + w >= W - band || y + hh >= H - band;
        if (touches && a >= minArea) { keep[i] = 1; counts.fingers++; }
      }
      if (counts.fingers) {
        const L = labels.data32S, fd = new cv.Mat(H, W, cv.CV_8UC1, new cv.Scalar(0)), f = fd.data;
        for (let i = 0; i < L.length; i++) if (keep[L[i]]) f[i] = 255;
        grow(cv, fd, Math.round(14 * scale)); // include the soft shadow round the finger
        cv.bitwise_or(fill, fd, fill);
        fd.delete();
      }
      free(ycc, skin, mRgb, l, h, k, labels, stats, cents);
    }
    // Marks Claude found (boxes) and eraser strokes.
    const nd = norm.data;
    for (const b of opts.boxes || []) {
      if (!b.on) continue;
      const pad = Math.round(8 * scale);
      const x1 = Math.max(0, Math.floor(Math.min(b.box[0], b.box[2]) - pad)), x2 = Math.min(W, Math.ceil(Math.max(b.box[0], b.box[2]) + pad));
      const y1 = Math.max(0, Math.floor(Math.min(b.box[1], b.box[3]) - pad)), y2 = Math.min(H, Math.ceil(Math.max(b.box[1], b.box[3]) + pad));
      const f = fill.data;
      // A box round a coloured mark (a red line through print, a blue circle): remove only the colour, keep black print.
      let ink = 0, coloured = 0;
      for (let y = y1; y < y2; y += 2) for (let x = x1; x < x2; x += 2) {
        const j = (y * W + x) * 4, L = (nd[j] * 77 + nd[j + 1] * 150 + nd[j + 2] * 29) >> 8;
        if (L < 215) { ink++; if (Math.max(nd[j], nd[j + 1], nd[j + 2]) - Math.min(nd[j], nd[j + 1], nd[j + 2]) > 60) coloured++; }
      }
      const colourOnly = b.kind !== 'finger' && ink > 0 && coloured / ink > 0.25;
      for (let y = y1; y < y2; y++) for (let x = x1; x < x2; x++) {
        const i = y * W + x, j = i * 4;
        const L = (nd[j] * 77 + nd[j + 1] * 150 + nd[j + 2] * 29) >> 8;
        if (colourOnly) {
          const sat = Math.max(nd[j], nd[j + 1], nd[j + 2]) - Math.min(nd[j], nd[j + 1], nd[j + 2]);
          if (L < 235 && sat > 45) f[i] = 255;
          continue;
        }
        if (b.kind === 'finger') f[i] = 255;                 // the whole box
        else if (b.kind === 'stain') { if (L > 120) f[i] = 255; } // keep dark print, clear the stain
        else if (L < 215) f[i] = 255;                        // handwriting: the ink inside the box
      }
    }
    if (opts.boxes && opts.boxes.some((b) => b.on && b.kind !== 'finger')) {
      // widen ink pixels a little so no grey outline remains
      const tmp = new cv.Mat(H, W, cv.CV_8UC1, new cv.Scalar(0));
      const f = fill.data, t = tmp.data;
      for (let i = 0; i < f.length; i++) t[i] = f[i];
      grow(cv, tmp, Math.round(2 * scale));
      cv.bitwise_or(fill, tmp, fill);
      tmp.delete();
    }
    for (const st of opts.strokes || []) {
      const r = Math.max(2, Math.round(st.r));
      for (let i = 0; i < st.pts.length; i++) {
        const a = st.pts[i], b = st.pts[Math.max(0, i - 1)];
        cv.line(fill, new cv.Point(Math.round(b[0]), Math.round(b[1])), new cv.Point(Math.round(a[0]), Math.round(a[1])), new cv.Scalar(255), 2 * r, cv.LINE_8);
      }
    }
    // Pen lines that cross print: keep the black print pixels (dark and grey, not coloured).
    {
      const pd = pen.data, f = fill.data;
      for (let i = 0; i < pd.length; i++) {
        if (!pd[i] || f[i]) continue;
        const j = i * 4, r = nd[j], g = nd[j + 1], b = nd[j + 2];
        const L = (r * 77 + g * 150 + b * 29) >> 8, sat = Math.max(r, g, b) - Math.min(r, g, b);
        if (!(L < 130 && sat < 50)) f[i] = 255;
      }
    }
    // Fill: paper colour estimated with the marks left out.
    const { bgs } = paperBackground(cv, m, fill, scale);
    const md = m.data, f = fill.data, b0 = bgs[0].data, b1 = bgs[1].data, b2 = bgs[2].data;
    for (let i = 0; i < f.length; i++) {
      if (!f[i]) continue;
      const j = i * 4;
      md[j] = b0[i]; md[j + 1] = b1[i]; md[j + 2] = b2[i];
    }
    const res = toImage(m);
    free(m, norm, fill, pen, rgb, hsv, ...bgs);
    return { img: res, counts };
  }

  function toImage(m) {
    return { width: m.cols, height: m.rows, data: new Uint8ClampedArray(m.data) };
  }

  // ---------- Filters ----------

  /**
   * Estimate the bare-paper colour at every point of the page (R, G, B backgrounds).
   * 1. Shrink the page. 2. Mark "paper" pixels: bright compared with their neighbourhood and
   * not strongly coloured. Text, photos and coloured blocks are not paper.
   * 3. Spread the paper colour into the gaps with a weighted blur (normalised convolution),
   * once at a fine scale and once at a coarse scale for big gaps.
   */
  function paperBackground(cv, rgba, exclude, scale = 1) {
    const W = rgba.cols, H = rgba.rows;
    const sw = Math.max(48, Math.round(W / 4)), sh = Math.max(48, Math.round((H * sw) / W));
    const small = new cv.Mat();
    cv.resize(rgba, small, new cv.Size(sw, sh), 0, 0, cv.INTER_AREA);
    const sd = small.data, N = sw * sh;
    const luma = new cv.Mat(sh, sw, cv.CV_8UC1), ld = luma.data;
    // Brightness = the brightest colour channel, not luma: paper under a blue or yellow light stays bright in
    // its own colour, while ink is dark in every channel.
    for (let i = 0, j = 0; i < N; i++, j += 4) ld[i] = Math.max(sd[j], sd[j + 1], sd[j + 2]);
    const localMax = new cv.Mat();
    const kb = odd(Math.min(sw, 69 * scale)); // about 35 mm: wider than any letter
    const kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(kb, kb));
    cv.dilate(luma, localMax, kernel);
    const mask = new cv.Mat(sh, sw, cv.CV_32FC1), md = mask.data32F, lm = localMax.data;
    let exd = null, exS = null;
    if (exclude) { exS = new cv.Mat(); cv.resize(exclude, exS, new cv.Size(sw, sh), 0, 0, cv.INTER_LINEAR); exd = exS.data; }
    // Paper may be tinted by the light (blue daylight, yellow lamp), so "paper" is not "grey": it is
    // bright for its neighbourhood AND the same colour as the bright pixels around it. A tinted patch
    // then counts as paper and is divided away; a highlighter stroke or a coloured mark differs from its
    // surroundings and stays (FG, 2 Dec 2026: a blue light patch on a till slip survived every filter).
    // A sharp shadow (a hand or the phone) over part of a narrow slip is smaller than the wide window, so
    // the shadowed paper is darker than the lit paper next to it and failed the test (FG, 2 Dec 2026: a
    // blue patch stayed after crop). The test now uses a small window (about 6 mm, still wider than a
    // letter); the wide window only rejects what is less than half as bright as the paper (black areas).
    const T = (root.ScanCore && root.ScanCore.TUNE) || {};
    const near = new cv.Mat();
    const ks = odd(Math.min(sw, (T.ks ?? 12) * scale));
    const kernelS = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(ks, ks));
    cv.dilate(luma, near, kernelS);
    const nm = near.data;
    const cand = new cv.Mat(sh, sw, cv.CV_32FC1), cd = cand.data32F;
    for (let i = 0; i < N; i++) cd[i] = ld[i] >= 0.82 * nm[i] && ld[i] >= (T.dark ?? 0.5) * lm[i] && ld[i] > 40 && !(exd && exd[i]) ? 1 : 0;
    free(near, kernelS);
    const sc = Math.max(2, kb / 2);
    const cden = new cv.Mat();
    cv.GaussianBlur(cand, cden, new cv.Size(0, 0), sc);
    const avg = [];
    for (let c = 0; c < 3; c++) {
      const v = new cv.Mat(sh, sw, cv.CV_32FC1), vd = v.data32F, a = new cv.Mat();
      for (let i = 0, j = c; i < N; i++, j += 4) vd[i] = sd[j] * cd[i];
      cv.GaussianBlur(v, a, new cv.Size(0, 0), sc);
      const ad = a.data32F, dd = cden.data32F;
      for (let i = 0; i < N; i++) ad[i] = dd[i] > 1e-3 ? ad[i] / dd[i] : sd[i * 4 + c];
      avg.push(a); v.delete();
    }
    const a0 = avg[0].data32F, a1 = avg[1].data32F, a2 = avg[2].data32F;
    let paper = 0;
    for (let i = 0, j = 0; i < N; i++, j += 4) {
      let ok = cd[i] === 1;
      if (ok) {
        const y = (sd[j] + sd[j + 1] + sd[j + 2]) / 3, ay = (a0[i] + a1[i] + a2[i]) / 3;
        const diff = Math.max(Math.abs(sd[j] - y - (a0[i] - ay)), Math.abs(sd[j + 1] - y - (a1[i] - ay)), Math.abs(sd[j + 2] - y - (a2[i] - ay)));
        ok = diff < 45;
      }
      md[i] = ok ? 1 : 0; paper += md[i];
    }
    free(cand, cden, ...avg);
    const out = [];
    const tw = Math.max(16, Math.round(sw / 4)), thh = Math.max(16, Math.round(sh / 4));
    const s1 = Math.max(1.5, (T.s1 ?? 16.5) * scale), s2 = Math.max(2, tw / 6);
    // A fine estimate (about 1 mm) follows the sharp edge of a shadow; the smooth one (about 8 mm) keeps
    // the paper even around blurry letters. The fine one is used only where the two differ over an area
    // (a shadow edge), not around single letters.
    const sF = Math.max(1, (T.sF ?? 2.5) * scale);
    const den1 = new cv.Mat(), denF = new cv.Mat(), maskT = new cv.Mat(), den2T = new cv.Mat(), den2 = new cv.Mat();
    cv.GaussianBlur(mask, den1, new cv.Size(0, 0), s1);
    cv.GaussianBlur(mask, denF, new cv.Size(0, 0), sF);
    cv.resize(mask, maskT, new cv.Size(tw, thh), 0, 0, cv.INTER_AREA);
    cv.GaussianBlur(maskT, den2T, new cv.Size(0, 0), s2);
    cv.resize(den2T, den2, new cv.Size(sw, sh), 0, 0, cv.INTER_LINEAR);
    const d1 = den1.data32F, dF = denF.data32F, d2 = den2.data32F;
    const smooth = [], fine = [];
    for (let c = 0; c < 3; c++) {
      const v = new cv.Mat(sh, sw, cv.CV_32FC1), vd = v.data32F;
      for (let i = 0, j = c; i < N; i++, j += 4) vd[i] = sd[j] * md[i];
      const num1 = new cv.Mat(), numF = new cv.Mat(), vT = new cv.Mat(), num2T = new cv.Mat(), num2 = new cv.Mat();
      cv.GaussianBlur(v, num1, new cv.Size(0, 0), s1);
      cv.GaussianBlur(v, numF, new cv.Size(0, 0), sF);
      cv.resize(v, vT, new cv.Size(tw, thh), 0, 0, cv.INTER_AREA);
      cv.GaussianBlur(vT, num2T, new cv.Size(0, 0), s2);
      cv.resize(num2T, num2, new cv.Size(sw, sh), 0, 0, cv.INTER_LINEAR);
      const n1 = num1.data32F, nF = numF.data32F, n2 = num2.data32F;
      const bs = new Float32Array(N), bf = new Float32Array(N);
      for (let i = 0; i < N; i++) {
        let b;
        if (d1[i] > 0.25) b = n1[i] / d1[i];
        else if (d2[i] > 0.02) {
          // blend fine and coarse estimates smoothly near the edge of a gap
          const t = d1[i] / 0.25, coarse = n2[i] / d2[i];
          b = d1[i] > 0.01 ? t * (n1[i] / d1[i]) + (1 - t) * coarse : coarse;
        } else b = lm[i];
        bs[i] = b;
        bf[i] = dF[i] > 0.2 ? nF[i] / dF[i] : b;
      }
      smooth.push(bs); fine.push(bf);
      free(v, num1, numF, vT, num2T, num2);
    }
    const diff = new cv.Mat(sh, sw, cv.CV_32FC1), dd = diff.data32F, diffB = new cv.Mat();
    for (let i = 0; i < N; i++) {
      const a = smooth[0][i] + smooth[1][i] + smooth[2][i], f = fine[0][i] + fine[1][i] + fine[2][i];
      dd[i] = Math.abs(f - a) / Math.max(48, a);
    }
    cv.GaussianBlur(diff, diffB, new cv.Size(0, 0), Math.max(1, s1 / 2));
    const db = diffB.data32F, lo = T.lo ?? 0.03, hi = T.hi ?? 0.06;
    for (let c = 0; c < 3; c++) {
      const bgS = new cv.Mat(sh, sw, cv.CV_8UC1), bd = bgS.data, bs = smooth[c], bf = fine[c];
      for (let i = 0; i < N; i++) {
        const w = Math.min(1, Math.max(0, (db[i] - lo) / (hi - lo)));
        bd[i] = Math.max(16, Math.min(255, bs[i] + w * (bf[i] - bs[i])));
      }
      const bg = new cv.Mat();
      cv.resize(bgS, bg, new cv.Size(W, H), 0, 0, cv.INTER_LINEAR);
      out.push(bg);
      bgS.delete();
    }
    free(diff, diffB, denF);
    free(small, luma, localMax, kernel, mask, den1, maskT, den2T, den2);
    if (exS) exS.delete();
    return { bgs: out, paperShare: paper / N };
  }

  /** Divide each colour channel by the paper colour: shadows and uneven light disappear. */
  function removeShadow(cv, rgba, scale = 1) {
    const { bgs, paperShare } = paperBackground(cv, rgba, undefined, scale);
    const chans = new cv.MatVector();
    cv.split(rgba, chans);
    const outV = new cv.MatVector();
    for (let i = 0; i < 3; i++) {
      const c = chans.get(i);
      const n = new cv.Mat();
      if (paperShare < 0.05) c.copyTo(n); // almost no paper visible (a photo): leave it alone
      else cv.divide(c, bgs[i], n, 255);
      outV.push_back(n);
      free(c, n, bgs[i]);
    }
    const a = chans.get(3); outV.push_back(a); a.delete();
    const out = new cv.Mat();
    cv.merge(outV, out);
    free(chans, outV);
    return out;
  }

  function lumaHist(d) {
    const h = new Uint32Array(256);
    for (let i = 0; i < d.length; i += 4) h[(d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8]++;
    return h;
  }
  function percentile(hist, p) {
    let total = 0; for (const v of hist) total += v;
    let acc = 0; const target = total * p;
    for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc >= target) return i; }
    return 255;
  }

  /** Map [lo,hi] to [0,255] with a gamma curve; same curve on R, G and B so colours keep their hue. */
  function levels(d, lo, hi, gamma) {
    if (hi - lo < 64) { const mid = (hi + lo) / 2; lo = Math.max(0, mid - 32); hi = Math.min(255, mid + 32); }
    const lut = new Uint8ClampedArray(256);
    for (let v = 0; v < 256; v++) {
      const t = Math.min(1, Math.max(0, (v - lo) / (hi - lo)));
      lut[v] = Math.round(255 * Math.pow(t, gamma));
    }
    for (let i = 0; i < d.length; i += 4) { d[i] = lut[d[i]]; d[i + 1] = lut[d[i + 1]]; d[i + 2] = lut[d[i + 2]]; }
  }

  function saturate(d, k) {
    for (let i = 0; i < d.length; i += 4) {
      const y = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
      d[i] = clamp(y + (d[i] - y) * k); d[i + 1] = clamp(y + (d[i + 1] - y) * k); d[i + 2] = clamp(y + (d[i + 2] - y) * k);
    }
  }

  /**
   * Colour clean-up for Magic: a light colour cast (bluish daylight, yellow lamp) makes black print look
   * navy or brown. Slightly coloured pixels become neutral grey/black; clearly coloured ones (blue pen,
   * red stamp, logos) keep their colour, boosted a little.
   */
  function neutralizeCast(d, boost) {
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i], g = d[i + 1], b = d[i + 2];
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      const t = Math.min(1, Math.max(0, (sat - 70) / 70));
      const k = t * t * (3 - 2 * t) * boost;
      const y = (r * 77 + g * 150 + b * 29) >> 8;
      d[i] = clamp(y + (r - y) * k); d[i + 1] = clamp(y + (g - y) * k); d[i + 2] = clamp(y + (b - y) * k);
    }
  }

  function toGray(d) {
    for (let i = 0; i < d.length; i += 4) {
      const y = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
      d[i] = d[i + 1] = d[i + 2] = y;
    }
  }

  /**
   * Crisp text. After shadow removal paper is near white and ink is darker. Blurry photos leave
   * letters grey with fuzzy edges. This S-curve sends half-dark pixels to solid ink and fuzzy edge
   * pixels to white, so strokes look sharp and black. Colourful pixels (logos, photos) get a gentle
   * curve so they keep their shading. Ink colour is kept: only the darkness of a pixel changes.
   */
  function crispText(d, opts) {
    const h = lumaHist(d);
    const ink = percentile(h, 0.008);
    const paper = Math.max(percentile(h, 0.6), ink + 60);
    const lo = opts.lo, hi = opts.hi, span = paper - ink;
    const strongLut = new Float32Array(256), softLut = new Float32Array(256);
    for (let v = 0; v < 256; v++) {
      const t = Math.min(1, Math.max(0, (v - ink) / span));
      if (opts.mode === 'gamma') {
        // Darken faint ink instead of cutting it: everything above `white` is paper (pure white),
        // below it the darkness is raised by a power curve, so thin or faded strokes stay whole.
        strongLut[v] = t >= opts.white ? 255 : 255 * Math.pow(t / opts.white, opts.gamma);
      } else {
        const u = Math.min(1, Math.max(0, (t - lo) / (hi - lo)));
        strongLut[v] = 255 * u * u * (3 - 2 * u); // smoothstep: keeps a soft edge, no jaggies
      }
      softLut[v] = 255 * Math.pow(t, 1.25);
    }
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i], g = d[i + 1], b = d[i + 2];
      const L = (r * 77 + g * 150 + b * 29) >> 8;
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      const w = Math.min(1, Math.max(0, (sat - 35) / 55)); // 0 = neutral ink, 1 = colourful
      const nl = strongLut[L] * (1 - w) + softLut[L] * w;
      if (L >= 254) { d[i] = d[i + 1] = d[i + 2] = nl; continue; }
      // scale each channel's darkness the same way, so blue ink stays blue
      const k = (255 - nl) / (255 - L);
      d[i] = clamp(255 - (255 - r) * k); d[i + 1] = clamp(255 - (255 - g) * k); d[i + 2] = clamp(255 - (255 - b) * k);
    }
  }

  /** Sharpen: add back the difference from a blurred copy. */
  function sharpen(cv, m, amount, scale, radius = 1.2) {
    const blur = new cv.Mat(), out = new cv.Mat();
    const sigma = Math.max(0.6, radius * scale);
    cv.GaussianBlur(m, blur, new cv.Size(0, 0), sigma);
    cv.addWeighted(m, 1 + amount, blur, -amount, 0, out);
    blur.delete();
    return out;
  }

  /** Apply one filter to a straightened page. Input and output: RGBA ImageData-like. */
  function applyFilter(cv, img, name, dpi) {
    const scale = (dpi || (200 * img.width) / 1654) / 200; // 1.0 at 200 dots per inch
    let m = cv.matFromImageData(img);
    const swap = (n) => { m.delete(); m = n; };
    switch (name) {
      case 'magic': {
        const T = root.ScanCore.TUNE || {};
        swap(removeShadow(cv, m, scale));
        // FG, 2 Dec 2026 (a real till slip): the old hard cut erased faint thermal print. Now: a gentle
        // sharpen, then a curve that darkens faint ink and turns paper white, then black stays black.
        swap(sharpen(cv, m, T.amount ?? 0.6, scale, T.radius ?? 1.0));
        crispText(m.data, T.curve ?? { mode: 'gamma', white: 0.90, gamma: 1.5 });
        if (T.neutral === false) saturate(m.data, 1.3); else neutralizeCast(m.data, 1.3);
        break;
      }
      case 'noshadow': {
        swap(removeShadow(cv, m, scale));
        const d = m.data, h = lumaHist(d);
        levels(d, percentile(h, 0.005), Math.max(percentile(h, 0.9), 220), 1);
        break;
      }
      case 'lighten': {
        const d = m.data, h = lumaHist(d);
        levels(d, percentile(h, 0.005), percentile(h, 0.985), 0.75);
        saturate(d, 1.1);
        break;
      }
      case 'gray': {
        swap(removeShadow(cv, m, scale));
        swap(sharpen(cv, m, 0.6, scale, 1.0));
        crispText(m.data, { mode: 'gamma', white: 0.90, gamma: 1.5 }); // before grey, so coloured areas keep their shading
        toGray(m.data);
        break;
      }
      case 'bw': {
        swap(removeShadow(cv, m, scale));
        const g = new cv.Mat(), sh = new cv.Mat(), big = new cv.Mat(), th = new cv.Mat();
        cv.cvtColor(m, g, cv.COLOR_RGBA2GRAY);
        const gs = sharpen(cv, g, 1.2, scale, 1.8);
        // 1.5x bigger (300 dots per inch) before cutting to black and white: smooth letter edges.
        cv.resize(gs, big, new cv.Size(Math.round(g.cols * 1.5), Math.round(g.rows * 1.5)), 0, 0, cv.INTER_CUBIC);
        cv.adaptiveThreshold(big, th, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, odd(45 * scale), 12);
        const h = new Uint32Array(256); for (const v of big.data) h[v]++;
        const ink = percentile(h, 0.008), paper = Math.max(percentile(h, 0.6), ink + 60);
        const mid = ink + (paper - ink) * 0.55;
        const t = th.data, n = big.data;
        for (let i = 0; i < t.length; i++) {
          if (n[i] < mid) t[i] = 0; // clearly ink
          else if (n[i] > ink + (paper - ink) * 0.85) t[i] = 255; // clearly paper: no grain
        }
        cv.medianBlur(th, sh, 3);
        cv.cvtColor(sh, m, cv.COLOR_GRAY2RGBA);
        free(g, gs, sh, big, th);
        break;
      }
      default: break; // 'original'
    }
    const res = toImage(m);
    m.delete();
    return res;
  }

  /** Scale an RGBA ImageData-like to a given width (for filter previews). */
  function shrink(cv, img, width) {
    const m = cv.matFromImageData(img), out = new cv.Mat();
    const w = Math.min(width, img.width);
    cv.resize(m, out, new cv.Size(w, Math.round((img.height * w) / img.width)), 0, 0, cv.INTER_AREA);
    const res = toImage(out);
    free(m, out);
    return res;
  }

  root.ScanCore = {
    DPI, PAGE_SIZES, SLIP_WIDTHS_MM, FILTERS, detectPage, pageSize, suggestSize, warpPage, applyFilter, shrink, orderCorners,
    expandCorners, modelInput, applyGrid, trimToPage, rotateImage, UVDOC_W, UVDOC_H,
    warpSpread, findSpine, cropScale, cleanPage,
  };
})(typeof self !== 'undefined' ? self : globalThis);
