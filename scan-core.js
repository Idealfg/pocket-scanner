/* Pocket Scanner – image pipeline (runs in a Web Worker and in Node tests).
 * Every function takes the OpenCV.js module `cv` as its first argument.
 * All cv.Mat objects are freed with .delete() before returning.
 */
(function (root) {
  'use strict';

  // Output resolution: 200 dots per inch.
  const DPI = 200;
  const PAGE_SIZES = {
    a4: { wIn: 210 / 25.4, hIn: 297 / 25.4 },
    letter: { wIn: 8.5, hIn: 11 },
  };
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
    const [tl, tr, br, bl] = corners;
    const w = (dist(tl, tr) + dist(bl, br)) / 2;
    const h = (dist(tl, bl) + dist(tr, br)) / 2;
    const landscape = w > h * 1.05;
    let wIn, hIn;
    if (PAGE_SIZES[mode]) {
      ({ wIn, hIn } = PAGE_SIZES[mode]);
      if (landscape) [wIn, hIn] = [hIn, wIn];
    } else {
      // "auto": keep the measured proportions, long side as long as A4.
      const long = PAGE_SIZES.a4.hIn;
      if (w >= h) { wIn = long; hIn = (long * h) / w; } else { hIn = long; wIn = (long * w) / h; }
    }
    return { px: [Math.round(wIn * DPI), Math.round(hIn * DPI)], pt: [wIn * 72, hIn * 72] };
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
    const { px } = pageSize(corners, sizeMode);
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
    free(src, from, to, M, out, rot);
    return res;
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
  function paperBackground(cv, rgba) {
    const W = rgba.cols, H = rgba.rows;
    const sw = Math.max(48, Math.round(W / 4)), sh = Math.max(48, Math.round((H * sw) / W));
    const small = new cv.Mat();
    cv.resize(rgba, small, new cv.Size(sw, sh), 0, 0, cv.INTER_AREA);
    const sd = small.data, N = sw * sh;
    const luma = new cv.Mat(sh, sw, cv.CV_8UC1), ld = luma.data;
    for (let i = 0, j = 0; i < N; i++, j += 4) ld[i] = (sd[j] * 77 + sd[j + 1] * 150 + sd[j + 2] * 29) >> 8;
    const localMax = new cv.Mat();
    const kb = odd(sw / 6);
    const kernel = cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(kb, kb));
    cv.dilate(luma, localMax, kernel);
    const mask = new cv.Mat(sh, sw, cv.CV_32FC1), md = mask.data32F, lm = localMax.data;
    let paper = 0;
    for (let i = 0, j = 0; i < N; i++, j += 4) {
      const mx = Math.max(sd[j], sd[j + 1], sd[j + 2]), mn = Math.min(sd[j], sd[j + 1], sd[j + 2]);
      const ok = ld[i] >= 0.82 * lm[i] && mx - mn < 60 && ld[i] > 40;
      md[i] = ok ? 1 : 0; paper += md[i];
    }
    const out = [];
    const tw = Math.max(16, Math.round(sw / 4)), thh = Math.max(16, Math.round(sh / 4));
    const s1 = sw / 25, s2 = tw / 6;
    const den1 = new cv.Mat(), maskT = new cv.Mat(), den2T = new cv.Mat(), den2 = new cv.Mat();
    cv.GaussianBlur(mask, den1, new cv.Size(0, 0), s1);
    cv.resize(mask, maskT, new cv.Size(tw, thh), 0, 0, cv.INTER_AREA);
    cv.GaussianBlur(maskT, den2T, new cv.Size(0, 0), s2);
    cv.resize(den2T, den2, new cv.Size(sw, sh), 0, 0, cv.INTER_LINEAR);
    const d1 = den1.data32F, d2 = den2.data32F;
    for (let c = 0; c < 3; c++) {
      const v = new cv.Mat(sh, sw, cv.CV_32FC1), vd = v.data32F;
      for (let i = 0, j = c; i < N; i++, j += 4) vd[i] = sd[j] * md[i];
      const num1 = new cv.Mat(), vT = new cv.Mat(), num2T = new cv.Mat(), num2 = new cv.Mat();
      cv.GaussianBlur(v, num1, new cv.Size(0, 0), s1);
      cv.resize(v, vT, new cv.Size(tw, thh), 0, 0, cv.INTER_AREA);
      cv.GaussianBlur(vT, num2T, new cv.Size(0, 0), s2);
      cv.resize(num2T, num2, new cv.Size(sw, sh), 0, 0, cv.INTER_LINEAR);
      const n1 = num1.data32F, n2 = num2.data32F;
      const bgS = new cv.Mat(sh, sw, cv.CV_8UC1), bd = bgS.data;
      for (let i = 0; i < N; i++) {
        let b;
        if (d1[i] > 0.25) b = n1[i] / d1[i];
        else if (d2[i] > 0.02) {
          // blend fine and coarse estimates smoothly near the edge of a gap
          const t = d1[i] / 0.25, coarse = n2[i] / d2[i];
          b = d1[i] > 0.01 ? t * (n1[i] / d1[i]) + (1 - t) * coarse : coarse;
        } else b = lm[i];
        bd[i] = Math.max(16, Math.min(255, b));
      }
      const bg = new cv.Mat();
      cv.resize(bgS, bg, new cv.Size(W, H), 0, 0, cv.INTER_LINEAR);
      out.push(bg);
      free(v, num1, vT, num2T, num2, bgS);
    }
    free(small, luma, localMax, kernel, mask, den1, maskT, den2T, den2);
    return { bgs: out, paperShare: paper / N };
  }

  /** Divide each colour channel by the paper colour: shadows and uneven light disappear. */
  function removeShadow(cv, rgba) {
    const { bgs, paperShare } = paperBackground(cv, rgba);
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
      const u = Math.min(1, Math.max(0, (t - lo) / (hi - lo)));
      strongLut[v] = 255 * u * u * (3 - 2 * u); // smoothstep: keeps a soft edge, no jaggies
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
  function applyFilter(cv, img, name) {
    const scale = img.width / 1654; // 1.0 at A4, 200 dpi
    let m = cv.matFromImageData(img);
    const swap = (n) => { m.delete(); m = n; };
    switch (name) {
      case 'magic': {
        swap(removeShadow(cv, m));
        swap(sharpen(cv, m, 1.4, scale, 1.8)); // strong, wide: undoes some focus blur
        crispText(m.data, { lo: 0.32, hi: 0.82 });
        saturate(m.data, 1.3);
        break;
      }
      case 'noshadow': {
        swap(removeShadow(cv, m));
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
        swap(removeShadow(cv, m));
        swap(sharpen(cv, m, 1.4, scale, 1.8));
        crispText(m.data, { lo: 0.30, hi: 0.85 }); // before grey, so coloured areas keep their shading
        toGray(m.data);
        break;
      }
      case 'bw': {
        swap(removeShadow(cv, m));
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

  root.ScanCore = { DPI, PAGE_SIZES, FILTERS, detectPage, pageSize, warpPage, applyFilter, shrink, orderCorners };
})(typeof self !== 'undefined' ? self : globalThis);
