/* Pocket Scanner – main app (screens, camera input, crop handles, flatten, clean-up, PDF export). */
import { loadDraft, saveDraft, clearDraft } from './store.js';

const $ = (id) => document.getElementById(id);
const MAX_PHOTO = 4096; // longest side kept from a camera photo (iPhone 12 MP photos stay full size; canvas limit is 16.7 MP)
const FILTER_NAMES = {
  magic: 'Magic', noshadow: 'No shadow', original: 'Original', lighten: 'Lighten', gray: 'Grey', bw: 'B&W',
};
const FILTER_ORDER = ['magic', 'noshadow', 'original', 'lighten', 'gray', 'bw'];
const KIND_NAMES = { handwriting: 'Writing', signature: 'Signature', finger: 'Finger', stain: 'Stain' };

const pref = {
  get(k, d) { try { return localStorage.getItem('ps.' + k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('ps.' + k, v); } catch { /* private mode */ } },
  del(k) { try { localStorage.removeItem('ps.' + k); } catch { /* private mode */ } },
};

// ---------- state ----------
// A page: { id, photo: Blob, photoW, photoH, corners, size, rotation, filter,
//           book: null | { side: 'L'|'R', spine }, flatten, grid: Float32Array | null,
//           clean: null | { blue, red, fingers, boxes, strokes },
//           base: Blob (straight page), cleaned: Blob | null, out: Blob (final page), pt: [w, h] }
const state = { title: '', pages: [] };
let editing = null; // { page, isNew, srcImg (pixels the filters start from) }
let cropping = null; // { page, isNew, img, corners, auto, book }
let cleaning = null; // clean-up screen state

class Cancelled extends Error {}

// ---------- workers ----------
function makeWorkerClient(url, idleMs) {
  let w = null, seq = 0, idle;
  const jobs = new Map();
  const start = () => {
    w = new Worker(url);
    w.onmessage = (e) => {
      const { id, ok, result, error, progress } = e.data;
      const j = jobs.get(id);
      if (!j) return;
      if (progress !== undefined) { if (j.onProgress) j.onProgress(progress); return; }
      jobs.delete(id);
      ok ? j.resolve(result) : j.reject(new Error(error));
    };
    w.onerror = (e) => {
      for (const j of jobs.values()) j.reject(new Error(e.message || 'Background engine failed'));
      jobs.clear(); w.terminate(); w = null;
    };
  };
  return (op, payload = {}, transfer = [], onProgress) => {
    if (!w) start();
    clearTimeout(idle);
    const id = ++seq;
    return new Promise((resolve, reject) => {
      jobs.set(id, { resolve, reject, onProgress });
      w.postMessage({ id, op, ...payload }, transfer);
    }).finally(() => {
      // The AI worker holds about 100 MB; let it go when not used for a while.
      if (idleMs && !jobs.size) idle = setTimeout(() => { if (w && !jobs.size) { w.terminate(); w = null; } }, idleMs);
    });
  };
}
const job = makeWorkerClient('scan-worker.js', 0);
const mlJob = makeWorkerClient('ml-worker.js', 90000);
const engineReady = job('warmup');

// ---------- small helpers ----------
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
function show(screen) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === screen));
}
function busy(msg) { $('busy-msg').textContent = msg || ''; $('busy').hidden = !msg; }
let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}
function fail(err) {
  busy(null);
  if (err instanceof Cancelled) return;
  console.error(err);
  toast('Something went wrong: ' + (err && err.message ? err.message : err), 5000);
}
function defaultTitle() {
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  return `Scan ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}.${p(d.getMinutes())}`;
}

function loadImage(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => resolve(img); // Safari keeps the object URL alive while the image is in use
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not open this picture')); };
    img.src = url;
  });
}
function releaseImage(img) { if (img && img.src.startsWith('blob:')) URL.revokeObjectURL(img.src); }

/** Draw an image (scaled) and read its pixels. Frees the canvas afterwards (iPhone memory limit). */
function pixels(img, maxSide) {
  const w0 = img.naturalWidth || img.width, h0 = img.naturalHeight || img.height;
  const s = Math.min(1, maxSide / Math.max(w0, h0));
  const w = Math.round(w0 * s), h = Math.round(h0 * s);
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h);
  c.width = c.height = 0;
  return data;
}
async function blobPixels(blob, maxSide = 5000) {
  const img = await loadImage(blob);
  try { return pixels(img, maxSide); } finally { releaseImage(img); }
}
function canvasFrom(imgData) {
  const c = document.createElement('canvas'); c.width = imgData.width; c.height = imgData.height;
  c.getContext('2d').putImageData(new ImageData(imgData.data, imgData.width, imgData.height), 0, 0);
  return c;
}
function toBlob(canvas, type, q) {
  return new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('Could not save the image'))), type, q));
}
async function encode(imgData, filter) {
  const c = canvasFrom(imgData);
  // Black-and-white pages stay sharp as PNG; colour and grey pages are JPEG.
  // The straight page before filters ('base') keeps extra quality because filters start from it.
  const b = filter === 'bw' ? await toBlob(c, 'image/png') : await toBlob(c, 'image/jpeg', filter === 'base' ? 0.92 : 0.85);
  c.width = c.height = 0;
  return b;
}
const plain = (d) => ({ width: d.width, height: d.height, data: d.data });
const copyOf = (d) => ({ width: d.width, height: d.height, data: new Uint8ClampedArray(d.data) });

// ---------- persistence (the current document survives app restarts) ----------
let saveTimer;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => saveDraft({ title: state.title, pages: state.pages }).catch(console.warn), 300);
}

// ---------- the page pipeline: photo -> straight (flat) page -> clean-up -> filter ----------

/** Ask for the free flattening model (downloads once), then get its grid for this page. */
async function flattenGrid(input) {
  const cached = await mlJob('cached');
  if (!cached && !confirm('Flattening uses a free AI model that runs on this phone.\n\nDownload it now? About 32 MB, only once. Use Wi-Fi if you can.')) {
    throw new Cancelled();
  }
  busy(cached ? 'Flattening the page…' : 'Downloading the flattening model… 0%');
  return mlJob('uvdoc', { input }, [input.buffer], (pct) => busy(pct < 100 ? `Downloading the flattening model… ${pct}%` : 'Flattening the page…'));
}

/** Photo -> straight page (page.base). Returns the base pixels. */
async function buildBase(page) {
  await engineReady;
  const full = await blobPixels(page.photo, MAX_PHOTO);
  const k = full.width / page.photoW; // 1 unless the canvas had to shrink
  let r = await job('build', {
    img: plain(full), corners: page.corners.map(([x, y]) => [x * k, y * k]), size: page.size,
    rotation: page.rotation, book: page.book, flatten: !!page.flatten, grid: page.grid || null,
  }, [full.data.buffer]);
  if (r.needGrid) {
    page.grid = await flattenGrid(r.input);
    r = await job('buildFinish', { grid: page.grid });
  }
  if (page.book && r.spine) page.book.spine = r.spine;
  page.base = await encode(r.base, 'base');
  page.pt = r.pt;
  page.dpi = r.dpi;
  return r.base;
}

/** Straight page -> clean-up -> filter. Fills page.cleaned and page.out. Returns the filter's source pixels. */
async function develop(page, baseImg) {
  const c = copyOf(baseImg);
  const r = await job('develop', { img: c, clean: page.clean || null, filter: page.filter, dpi: page.dpi }, [c.data.buffer]);
  page.out = await encode(r.out, page.filter);
  page.cleaned = r.cleaned ? await encode(r.cleaned, 'base') : null;
  return r.cleaned || baseImg;
}

async function processPage(page) {
  const base = await buildBase(page);
  return develop(page, base);
}

/** Marks and eraser strokes sit at page positions; they no longer fit after a crop, rotate or flatten change. */
function dropMarks(page) {
  if (!page.clean) return;
  const had = (page.clean.boxes || []).length + (page.clean.strokes || []).length;
  page.clean = { ...page.clean, boxes: [], strokes: [] };
  if (had) toast('Eraser marks were cleared because the page shape changed.');
}

// ---------- home ----------
const thumbUrls = new Map();
function renderHome() {
  const grid = $('pages');
  grid.textContent = '';
  const has = state.pages.length > 0;
  $('empty').hidden = has;
  $('title-wrap').hidden = !has;
  $('btn-new').hidden = !has;
  $('btn-pdf').disabled = !has;
  $('btn-camera-label').textContent = has ? 'Add page' : 'Take photo';
  $('doc-title').value = state.title;
  state.pages.forEach((p, i) => {
    let url = thumbUrls.get(p.out);
    if (!url) { url = URL.createObjectURL(p.out); thumbUrls.set(p.out, url); }
    const b = document.createElement('button');
    b.className = 'page-tile';
    b.innerHTML = '<img alt=""><span></span>';
    b.querySelector('img').src = url;
    b.querySelector('span').textContent = `Page ${i + 1}` + (p.flatten ? ' · flat' : '') + (p.clean ? ' · clean' : '');
    b.onclick = () => openEdit(p, false).catch(fail);
    grid.appendChild(b);
  });
  for (const [blob, url] of thumbUrls) {
    if (!state.pages.some((p) => p.out === blob)) { URL.revokeObjectURL(url); thumbUrls.delete(blob); }
  }
}

$('doc-title').addEventListener('input', (e) => { state.title = e.target.value; persist(); });
$('btn-camera').onclick = () => { $('in-camera').value = ''; $('in-camera').click(); };
$('btn-photos').onclick = () => { $('in-photos').value = ''; $('in-photos').click(); };
$('btn-new').onclick = async () => {
  if (!confirm('Start a new document? The pages on screen will be removed. Make a PDF first if you need them.')) return;
  state.pages = []; state.title = '';
  await clearDraft();
  renderHome();
};

// ---------- taking photos ----------
async function preparePhoto(file) {
  const img = await loadImage(file);
  // Keep a resized copy: smaller to store, and inside the iPhone canvas limit.
  const w0 = img.naturalWidth, h0 = img.naturalHeight;
  const s = Math.min(1, MAX_PHOTO / Math.max(w0, h0));
  let photo = file, photoW = w0, photoH = h0;
  if (s < 1 || !/jpe?g/i.test(file.type)) {
    const c = document.createElement('canvas');
    c.width = photoW = Math.round(w0 * s); c.height = photoH = Math.round(h0 * s);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    photo = await toBlob(c, 'image/jpeg', 0.9);
    c.width = c.height = 0;
  }
  releaseImage(img);
  return { photo, photoW, photoH };
}

async function detect(img, photoW) {
  await engineReady;
  const small = pixels(img, 900);
  const r = await job('detect', { img: plain(small) }, [small.data.buffer]);
  const k = photoW / small.width;
  return { found: r.found, corners: r.corners.map(([x, y]) => [x * k, y * k]) };
}

const newPage = (ph) => ({
  id: uid(), ...ph, size: pref.get('size', 'a4'), rotation: 0, filter: pref.get('filter', 'magic'),
  book: null, flatten: false, grid: null, clean: null, cleaned: null,
});

$('in-camera').onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    busy('Finding the page…');
    await openCrop(newPage(await preparePhoto(file)), true);
  } catch (err) { fail(err); }
};

$('in-photos').onchange = async (e) => {
  const files = [...e.target.files];
  if (!files.length) return;
  try {
    for (let i = 0; i < files.length; i++) {
      busy(`Scanning picture ${i + 1} of ${files.length}…`);
      const page = newPage(await preparePhoto(files[i]));
      const img = await loadImage(page.photo);
      page.corners = (await detect(img, page.photoW)).corners;
      releaseImage(img);
      await processPage(page);
      state.pages.push(page);
      if (!state.title) state.title = defaultTitle();
      persist();
    }
    busy(null);
    renderHome();
    if (files.length > 1) toast('Tap a page to fix its edges or filter.');
  } catch (err) { fail(err); }
};

// ---------- batch camera: photo after photo, each one a page ----------
let batch = null; // { stream, queue, count, pending, failed, lastUrl }
$('btn-batch').onclick = () => openBatch().catch(fail);

async function openBatch() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    toast('This browser cannot keep the camera open. Use Take photo.', 4000);
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 4032 }, height: { ideal: 3024 } },
    });
  } catch (err) {
    toast('The camera did not open (' + (err.name || 'error') + '). Allow the camera for this page, or use Take photo.', 5000);
    return;
  }
  const v = $('batch-video');
  v.srcObject = stream;
  try { await v.play(); } catch { /* autoplay attribute covers it */ }
  batch = { stream, queue: Promise.resolve(), count: 0, pending: 0, failed: 0, lastUrl: null };
  $('batch-count').textContent = '0';
  $('batch-last').removeAttribute('src');
  $('batch-status').textContent = 'Point at a page and tap the round button. Each photo becomes a page.';
  show('batch');
}

function batchStatus() {
  const b = batch;
  if (!b) return;
  $('batch-status').textContent = b.pending
    ? `${b.count} photo${b.count > 1 ? 's' : ''} · straightening ${b.pending}… keep going`
    : `${b.count} page${b.count === 1 ? '' : 's'} ready. Take the next one, or tap Done.`;
}

$('batch-shoot').onclick = async () => {
  const b = batch, v = $('batch-video');
  if (!b || !v.videoWidth) return;
  const f = $('batch-flash'); f.classList.add('on'); setTimeout(() => f.classList.remove('on'), 60);
  const c = document.createElement('canvas');
  c.width = v.videoWidth; c.height = v.videoHeight;
  c.getContext('2d').drawImage(v, 0, 0);
  const blob = await toBlob(c, 'image/jpeg', 0.92);
  c.width = c.height = 0;
  b.count++; b.pending++;
  $('batch-count').textContent = String(b.count);
  if (b.lastUrl) URL.revokeObjectURL(b.lastUrl);
  b.lastUrl = URL.createObjectURL(blob);
  $('batch-last').src = b.lastUrl;
  batchStatus();
  b.queue = b.queue.then(() => addBatchPage(blob))
    .catch((err) => { b.failed++; console.error(err); })
    .finally(() => { b.pending--; batchStatus(); });
};

async function addBatchPage(blob) {
  const page = newPage(await preparePhoto(new File([blob], 'batch.jpg', { type: 'image/jpeg' })));
  const img = await loadImage(page.photo);
  const det = await detect(img, page.photoW);
  releaseImage(img);
  page.corners = det.corners;
  const s = det.found && suggestSize(page.corners);
  if (s) page.size = s;
  await processPage(page);
  state.pages.push(page);
  if (!state.title) state.title = defaultTitle();
  persist();
}

function stopBatchCamera(b) {
  b.stream.getTracks().forEach((t) => t.stop());
  $('batch-video').srcObject = null;
}
$('batch-done').onclick = async () => {
  const b = batch;
  if (!b) return;
  batch = null;
  stopBatchCamera(b);
  if (b.pending) busy(`Saving ${b.pending} more page${b.pending > 1 ? 's' : ''}…`);
  await b.queue;
  busy(null);
  if (b.lastUrl) URL.revokeObjectURL(b.lastUrl);
  show('home'); renderHome();
  if (b.count) toast(`${b.count - b.failed} page${b.count - b.failed === 1 ? '' : 's'} added${b.failed ? `, ${b.failed} failed` : ''}. Tap a page to fix its edges or filter.`, 4000);
};
// Let the camera go when the app goes to the background; Done still saves the pages.
document.addEventListener('visibilitychange', () => {
  if (document.hidden && batch) { stopBatchCamera(batch); $('batch-status').textContent = 'Camera paused. Tap Done to save the pages.'; }
});

// ---------- crop screen ----------
const cropCanvas = $('crop-canvas');
const view = { s: 1, ox: 0, oy: 0, dpr: 1 };
let drag = null;

async function openCrop(page, isNew) {
  const img = await loadImage(page.photo);
  let auto = null;
  if (!page.corners || isNew) {
    busy('Finding the page…');
    auto = await detect(img, page.photoW);
    page.corners = auto.corners;
  }
  busy(null);
  if (cropping) releaseImage(cropping.img);
  cropping = {
    page, isNew, img, corners: page.corners.map((p) => p.slice()), auto,
    book: isNew ? pref.get('book', '0') === '1' : !!page.book,
  };
  $('crop-msg').textContent = auto && !auto.found
    ? 'No page edges found. Drag the corners.'
    : 'Drag the corners to the page edges';
  if (isNew && auto && auto.found) {
    const s = suggestSize(page.corners);
    if (s) {
      // a slip or a card is never an open book
      cropping.book = false;
      page.size = s;
      toast(s === 'id' ? 'Looks like a card: size set to ID card.' : 'Looks like a slip: size set to Slip 80 mm. Change it below if needed.', 3500);
    }
  }
  $('size-select').value = page.size;
  renderBookToggle();
  show('crop');
  requestAnimationFrame(drawCrop);
}

function renderBookToggle() {
  const on = cropping.book;
  $('crop-book').classList.toggle('on', on);
  $('crop-book').setAttribute('aria-pressed', on ? 'true' : 'false');
  $('crop-book').disabled = !cropping.isNew && !cropping.page.book; // a single page cannot turn into two later
  $('size-select').disabled = on;
  if (cropping.corners) drawCrop();
}

function layoutCrop() {
  const r = cropCanvas.getBoundingClientRect();
  view.dpr = window.devicePixelRatio || 1;
  cropCanvas.width = Math.round(r.width * view.dpr);
  cropCanvas.height = Math.round(r.height * view.dpr);
  const pad = 22; // room so corner handles on the photo border can still be grabbed
  const { photoW, photoH } = cropping.page;
  view.s = Math.min((r.width - pad * 2) / photoW, (r.height - pad * 2) / photoH);
  view.ox = (r.width - photoW * view.s) / 2;
  view.oy = (r.height - photoH * view.s) / 2;
}
const toScreen = ([x, y]) => [view.ox + x * view.s, view.oy + y * view.s];
const toPhoto = ([x, y]) => [
  Math.max(0, Math.min(cropping.page.photoW, (x - view.ox) / view.s)),
  Math.max(0, Math.min(cropping.page.photoH, (y - view.oy) / view.s)),
];

function isConvex(q) {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4];
    const z = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (Math.abs(z) < 1e-6) return false;
    if (!sign) sign = Math.sign(z); else if (Math.sign(z) !== sign) return false;
  }
  return true;
}

function drawCrop() {
  if (!cropping) return;
  layoutCrop();
  const ctx = cropCanvas.getContext('2d');
  const { dpr } = view;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const W = cropCanvas.width / dpr, H = cropCanvas.height / dpr;
  ctx.clearRect(0, 0, W, H);
  const { page, img } = cropping;
  ctx.drawImage(img, view.ox, view.oy, page.photoW * view.s, page.photoH * view.s);
  const q = cropping.corners.map(toScreen);
  const ok = isConvex(cropping.corners);
  // dim everything outside the page
  ctx.save();
  ctx.fillStyle = 'rgba(0,0,0,.5)';
  ctx.beginPath(); ctx.rect(0, 0, W, H);
  ctx.moveTo(q[0][0], q[0][1]); for (let i = 3; i >= 0; i--) ctx.lineTo(q[i][0], q[i][1]); ctx.closePath();
  ctx.fill('evenodd');
  ctx.restore();
  ctx.lineWidth = 2.5; ctx.strokeStyle = ok ? '#2bd9c5' : '#ff5a4f';
  ctx.beginPath(); q.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y))); ctx.closePath(); ctx.stroke();
  if (cropping.book) {
    // dashed middle line: where the two pages meet (the app finds the exact fold itself)
    const mt = [(q[0][0] + q[1][0]) / 2, (q[0][1] + q[1][1]) / 2], mb = [(q[3][0] + q[2][0]) / 2, (q[3][1] + q[2][1]) / 2];
    ctx.save(); ctx.setLineDash([8, 6]); ctx.beginPath(); ctx.moveTo(...mt); ctx.lineTo(...mb); ctx.stroke(); ctx.restore();
  }
  for (const [x, y] of q) {
    ctx.beginPath(); ctx.arc(x, y, 13, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255,255,255,.25)'; ctx.fill();
    ctx.lineWidth = 3; ctx.stroke();
  }
  if (drag) drawLoupe(ctx, q[drag.i], W);
  $('crop-next').disabled = !ok;
}

/** Magnifier: shows the area under the finger so the corner can be placed exactly. */
function drawLoupe(ctx, [x, y], W) {
  const R = 58, Z = 2.6;
  const cx = x < W / 2 ? W - R - 14 : R + 14, cy = R + 14;
  const { page, img } = cropping;
  ctx.save();
  ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.clip();
  ctx.fillStyle = '#000'; ctx.fillRect(cx - R, cy - R, R * 2, R * 2);
  const s = view.s * Z;
  ctx.drawImage(img, cx - (x - view.ox) * Z, cy - (y - view.oy) * Z, page.photoW * s, page.photoH * s);
  ctx.strokeStyle = '#2bd9c5'; ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.moveTo(cx - 12, cy); ctx.lineTo(cx + 12, cy); ctx.moveTo(cx, cy - 12); ctx.lineTo(cx, cy + 12); ctx.stroke();
  ctx.restore();
  ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.strokeStyle = '#fff'; ctx.lineWidth = 3; ctx.stroke();
}

function canvasPos(canvas, e) { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }
cropCanvas.addEventListener('pointerdown', (e) => {
  if (!cropping) return;
  const p = canvasPos(cropCanvas, e);
  const q = cropping.corners.map(toScreen);
  let best = -1, bd = 48;
  q.forEach((c, i) => { const d = Math.hypot(c[0] - p[0], c[1] - p[1]); if (d < bd) { bd = d; best = i; } });
  if (best < 0) return;
  // keep the offset so the corner does not jump under the finger
  drag = { i: best, dx: q[best][0] - p[0], dy: q[best][1] - p[1] };
  cropCanvas.setPointerCapture(e.pointerId);
  drawCrop();
});
cropCanvas.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const [x, y] = canvasPos(cropCanvas, e);
  cropping.corners[drag.i] = toPhoto([x + drag.dx, y + drag.dy]);
  drawCrop();
});
const endDrag = () => { if (drag) { drag = null; drawCrop(); } };
cropCanvas.addEventListener('pointerup', endDrag);
cropCanvas.addEventListener('pointercancel', endDrag);
window.addEventListener('resize', () => { if (cropping) drawCrop(); if (cleaning) drawClean(); });

$('size-select').onchange = (e) => {
  if (!cropping || cropping.book) return;
  const v = e.target.value;
  cropping.page.size = v;
  // Paper sizes are remembered for the next scan; slips and cards are chosen per page.
  if (['a4', 'letter', 'legal', 'a5', 'a6', 'auto'].includes(v)) pref.set('size', v);
};

/** Long and thin = till slip; card-shaped = ID card. Same rule as ScanCore.suggestSize. */
function suggestSize(c) {
  const d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const w = (d(c[0], c[1]) + d(c[3], c[2])) / 2, h = (d(c[0], c[3]) + d(c[1], c[2])) / 2;
  const r = Math.max(w, h) / Math.max(1, Math.min(w, h));
  if (r >= 2.0) return 'slip80';
  if (r >= 1.54 && r <= 1.64) return 'id';
  return null;
}
$('crop-book').onclick = () => {
  cropping.book = !cropping.book;
  if (cropping.isNew) pref.set('book', cropping.book ? '1' : '0');
  renderBookToggle();
};
$('crop-full').onclick = () => {
  const { photoW: w, photoH: h } = cropping.page;
  cropping.corners = [[0, 0], [w, 0], [w, h], [0, h]]; drawCrop();
};
$('crop-auto').onclick = async () => {
  try {
    if (!cropping.auto) { busy('Finding the page…'); cropping.auto = await detect(cropping.img, cropping.page.photoW); busy(null); }
    if (!cropping.auto.found) toast('No page edges found in this photo.');
    cropping.corners = cropping.auto.corners.map((p) => p.slice()); drawCrop();
  } catch (err) { fail(err); }
};
$('crop-cancel').onclick = () => {
  const { isNew, page } = cropping;
  releaseImage(cropping.img); cropping = null;
  if (isNew) { show('home'); renderHome(); } else openEdit(page, false).catch(fail);
};
$('crop-next').onclick = async () => {
  const { page, isNew, book } = cropping;
  const changed = !isNew && JSON.stringify(page.corners) !== JSON.stringify(cropping.corners);
  page.corners = cropping.corners;
  releaseImage(cropping.img); cropping = null;
  try {
    if (changed) { page.grid = null; if (page.book) page.book.spine = null; dropMarks(page); }
    if (isNew && book) {
      // Two facing pages: one photo, two pages (left and right of the fold).
      busy('Splitting the two pages…');
      const left = { ...page, book: { side: 'L', spine: null } };
      const right = { ...page, id: uid(), book: { side: 'R', spine: null } };
      await processPage(left);
      right.book.spine = left.book.spine; // same fold for both halves
      await processPage(right);
      state.pages.push(left, right);
      if (!state.title) state.title = defaultTitle();
      persist(); busy(null);
      toast('Two pages added. Tap Flatten if the pages curve.');
      await openEdit(left, true);
      return;
    }
    busy('Straightening the page…');
    const src = await processPage(page);
    if (isNew) {
      state.pages.push(page);
      if (!state.title) state.title = defaultTitle();
    }
    persist();
    busy(null);
    await openEdit(page, isNew, src);
  } catch (err) { fail(err); show('home'); renderHome(); }
};

// ---------- edit screen ----------
let editUrl;
async function openEdit(page, isNew, srcImg) {
  if (!srcImg) srcImg = await blobPixels(page.cleaned || page.base);
  editing = { page, isNew, srcImg };
  $('edit-title').textContent = `Page ${state.pages.indexOf(page) + 1} of ${state.pages.length}`;
  $('edit-flatten').classList.toggle('on', !!page.flatten);
  $('edit-clean').classList.toggle('on', !!page.clean);
  setEditImage(page.out);
  setReviewMode(false);
  show('edit');
  renderFilters();
}
function setEditImage(blob) {
  if (editUrl) URL.revokeObjectURL(editUrl);
  editUrl = URL.createObjectURL(blob);
  $('edit-img').src = editUrl;
}

async function renderFilters() {
  const box = $('filters');
  box.textContent = '';
  const tiles = {};
  for (const f of FILTER_ORDER) {
    const b = document.createElement('button');
    b.className = 'filter' + (editing.page.filter === f ? ' on' : '');
    const c = document.createElement('canvas'); c.width = 64; c.height = 88;
    const s = document.createElement('span'); s.textContent = FILTER_NAMES[f];
    b.append(c, s);
    b.onclick = () => chooseFilter(f).catch(fail);
    box.appendChild(b);
    tiles[f] = c;
  }
  // previews are made from a small copy of the page
  const src = copyOf(editing.srcImg);
  const prev = await job('previews', { img: src, width: 128, dpi: editing.page.dpi }, [src.data.buffer]);
  for (const f of FILTER_ORDER) {
    const c = tiles[f], p = prev[f];
    const pc = canvasFrom(p);
    const ctx = c.getContext('2d');
    const s = Math.min(c.width / p.width, c.height / p.height);
    const w = p.width * s, h = p.height * s;
    ctx.drawImage(pc, (c.width - w) / 2, (c.height - h) / 2, w, h);
    pc.width = pc.height = 0;
  }
}

async function chooseFilter(f) {
  const page = editing.page;
  if (page.filter === f) return;
  busy('Applying filter…');
  const src = copyOf(editing.srcImg);
  const out = await job('filter', { img: src, filter: f, dpi: page.dpi }, [src.data.buffer]);
  page.filter = f; pref.set('filter', f);
  page.out = await encode(out, f);
  persist();
  setEditImage(page.out);
  document.querySelectorAll('.filter').forEach((b, i) => b.classList.toggle('on', FILTER_ORDER[i] === f));
  busy(null);
}

/** Before/after check: shows the new page; hold the button to see the old one. Resolves true for Keep. */
let reviewDone = null;
function setReviewMode(on) {
  $('edit').classList.toggle('reviewing', on);
}
function review(beforeBlob, afterBlob, title) {
  setEditImage(afterBlob);
  $('review-title').textContent = title;
  setReviewMode(true);
  const beforeUrl = URL.createObjectURL(beforeBlob);
  return new Promise((resolve) => {
    reviewDone = (keep) => {
      URL.revokeObjectURL(beforeUrl);
      reviewDone = null;
      setReviewMode(false);
      resolve(keep);
    };
    const showBefore = (on) => { $('edit-img').src = on ? beforeUrl : editUrl; $('review-before').classList.toggle('on', on); };
    $('review-before').onpointerdown = (e) => { e.preventDefault(); showBefore(true); };
    $('review-before').onpointerup = $('review-before').onpointerleave = $('review-before').onpointercancel = () => showBefore(false);
  });
}
$('review-keep').onclick = () => reviewDone && reviewDone(true);
$('review-undo').onclick = () => reviewDone && reviewDone(false);

const snapshot = (p) => ({ ...p, book: p.book && { ...p.book }, clean: p.clean && { ...p.clean } });

$('edit-done').onclick = () => { editing = null; show('home'); renderHome(); };
$('edit-crop').onclick = () => { const p = editing.page; editing = null; openCrop(p, false).catch(fail); };
$('edit-rotate').onclick = async () => {
  try {
    const p = editing.page;
    p.rotation = (p.rotation + 90) % 360;
    dropMarks(p);
    busy('Rotating…');
    const src = await processPage(p);
    persist();
    busy(null);
    await openEdit(p, false, src);
  } catch (err) { fail(err); }
};
$('edit-flatten').onclick = async () => {
  const p = editing.page;
  const before = snapshot(p);
  try {
    if (p.flatten) {
      p.flatten = false; p.grid = null; dropMarks(p);
      busy('Turning flattening off…');
      const src = await processPage(p);
      persist(); busy(null);
      await openEdit(p, false, src);
      toast('Flattening is off for this page.');
      return;
    }
    p.flatten = true; p.grid = null;
    dropMarks(p); // marks sit at page positions that move when the page is flattened
    busy('Flattening the page…');
    const src = await processPage(p);
    busy(null);
    const keep = await review(before.out, p.out, 'Flattened. Keep it?');
    if (keep) { persist(); await openEdit(p, false, src); } else { Object.assign(p, before); await openEdit(p, false); }
  } catch (err) {
    Object.assign(p, before);
    fail(err);
    if (editing) openEdit(p, false).catch(fail);
  }
};
$('edit-clean').onclick = () => { openClean(editing.page).catch(fail); };
$('edit-delete').onclick = () => {
  if (!confirm('Delete this page?')) return;
  state.pages = state.pages.filter((p) => p !== editing.page);
  editing = null; persist(); show('home'); renderHome();
};
$('edit-retake').onclick = () => {
  state.pages = state.pages.filter((p) => p !== editing.page);
  editing = null; persist(); show('home'); renderHome();
  $('in-camera').value = ''; $('in-camera').click();
};

// ---------- clean-up screen ----------
const cleanCanvas = $('clean-canvas');
const cview = { s: 1, ox: 0, oy: 0 };

async function openClean(page) {
  busy('Getting the page ready…');
  const baseImg = await blobPixels(page.base);
  const start = page.clean ? JSON.parse(JSON.stringify(page.clean)) : { blue: true, red: true, fingers: true, boxes: [], strokes: [] };
  cleaning = {
    page, baseImg, opts: start, eraser: false, stroke: null, before: null, preview: null, result: null,
    seq: 0, running: null,
  };
  cleaning.before = await loadImage(page.cleaned ? await encodeFilter(baseImg, page.filter, page.dpi) : page.out);
  document.querySelectorAll('#clean .chip[data-opt]').forEach((c) => c.classList.toggle('on', !!start[c.dataset.opt]));
  $('clean-eraser').classList.toggle('on', false);
  show('clean');
  await runClean();
  busy(null);
}

/** The page with only the filter (no clean-up): the "before" picture. */
async function encodeFilter(img, filter, dpi) {
  const c = copyOf(img);
  return encode(await job('filter', { img: c, filter, dpi }, [c.data.buffer]), filter);
}

const hasClean = (o) => o.blue || o.red || o.fingers || o.boxes.some((b) => b.on) || o.strokes.length > 0;

let cleanTimer;
function scheduleClean() { clearTimeout(cleanTimer); cleanTimer = setTimeout(() => runClean().catch(fail), 250); }

async function runClean() {
  const cl = cleaning;
  if (!cl) return;
  const my = ++cl.seq;
  $('clean-status').textContent = 'Cleaning…';
  const task = (async () => {
    const c = copyOf(cl.baseImg);
    const opts = JSON.parse(JSON.stringify(cl.opts));
    const r = await job('develop', { img: c, clean: hasClean(opts) ? opts : null, filter: cl.page.filter, dpi: cl.page.dpi }, [c.data.buffer]);
    if (my !== cl.seq || cleaning !== cl) return; // a newer run started
    const out = await encode(r.out, cl.page.filter);
    const cleaned = r.cleaned ? await encode(r.cleaned, 'base') : null;
    const img = await loadImage(out);
    if (cl.preview) releaseImage(cl.preview);
    cl.preview = img;
    cl.result = { opts, out, cleaned };
    const parts = [];
    if (r.counts) {
      if (r.counts.blue) parts.push('blue pen');
      if (r.counts.red) parts.push('red pen');
      if (r.counts.fingers) parts.push(r.counts.fingers === 1 ? '1 finger' : `${r.counts.fingers} fingers`);
    }
    const nb = opts.boxes.filter((b) => b.on).length;
    if (nb) parts.push(nb === 1 ? '1 marked area' : `${nb} marked areas`);
    if (opts.strokes.length) parts.push('eraser');
    $('clean-status').textContent = parts.length ? 'Removed: ' + parts.join(', ') : 'Nothing found to remove.';
    drawClean();
  })();
  cl.running = task;
  await task;
}

function layoutClean() {
  const r = cleanCanvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  cleanCanvas.width = Math.round(r.width * dpr); cleanCanvas.height = Math.round(r.height * dpr);
  const { width: W, height: H } = cleaning.baseImg;
  cview.s = Math.min(r.width / W, r.height / H);
  cview.ox = (r.width - W * cview.s) / 2; cview.oy = (r.height - H * cview.s) / 2;
  cview.dpr = dpr;
}
const cToPage = ([x, y]) => [(x - cview.ox) / cview.s, (y - cview.oy) / cview.s];
const cToScreen = ([x, y]) => [cview.ox + x * cview.s, cview.oy + y * cview.s];

function drawClean(showBefore) {
  const cl = cleaning;
  if (!cl) return;
  layoutClean();
  const ctx = cleanCanvas.getContext('2d');
  ctx.setTransform(cview.dpr, 0, 0, cview.dpr, 0, 0);
  const { width: W, height: H } = cl.baseImg;
  ctx.clearRect(0, 0, cleanCanvas.width, cleanCanvas.height);
  const pic = showBefore ? cl.before : (cl.preview || cl.before);
  if (pic) ctx.drawImage(pic, cview.ox, cview.oy, W * cview.s, H * cview.s);
  if (showBefore) return;
  // Claude's boxes: red = will be removed, grey dashed = kept
  ctx.font = '600 12px -apple-system, system-ui, sans-serif';
  for (const b of cl.opts.boxes) {
    const [x1, y1] = cToScreen([b.box[0], b.box[1]]), [x2, y2] = cToScreen([b.box[2], b.box[3]]);
    ctx.save();
    ctx.lineWidth = 2;
    if (b.on) { ctx.strokeStyle = '#ff5a4f'; ctx.fillStyle = 'rgba(255,90,79,.12)'; ctx.fillRect(x1, y1, x2 - x1, y2 - y1); }
    else { ctx.strokeStyle = '#9aa7a5'; ctx.setLineDash([5, 4]); }
    ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
    const label = (b.on ? '✕ ' : '✓ keep ') + (KIND_NAMES[b.kind] || b.kind);
    const tw = ctx.measureText(label).width + 10;
    ctx.fillStyle = b.on ? '#ff5a4f' : '#5d6e6c';
    ctx.fillRect(x1, Math.max(0, y1 - 18), tw, 18);
    ctx.fillStyle = '#fff'; ctx.fillText(label, x1 + 5, Math.max(13, y1 - 5));
    ctx.restore();
  }
  // eraser stroke being drawn
  const st = cl.stroke;
  if (st && st.pts.length) {
    ctx.save();
    ctx.strokeStyle = 'rgba(255,90,79,.55)'; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    ctx.lineWidth = st.r * 2 * cview.s;
    ctx.beginPath();
    st.pts.forEach((p, i) => { const [x, y] = cToScreen(p); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
    if (st.pts.length === 1) { const [x, y] = cToScreen(st.pts[0]); ctx.lineTo(x + 0.1, y); }
    ctx.stroke(); ctx.restore();
  }
}

cleanCanvas.addEventListener('pointerdown', (e) => {
  const cl = cleaning;
  if (!cl) return;
  const p = cToPage(canvasPos(cleanCanvas, e));
  if (cl.eraser) {
    cl.stroke = { r: Math.max(6, 14 / cview.s), pts: [p] };
    cleanCanvas.setPointerCapture(e.pointerId);
    drawClean();
    return;
  }
  // tap a box: switch between remove and keep
  const hit = [...cl.opts.boxes].reverse().find((b) =>
    p[0] >= Math.min(b.box[0], b.box[2]) - 10 && p[0] <= Math.max(b.box[0], b.box[2]) + 10 &&
    p[1] >= Math.min(b.box[1], b.box[3]) - 24 && p[1] <= Math.max(b.box[1], b.box[3]) + 10);
  if (hit) { hit.on = !hit.on; drawClean(); scheduleClean(); }
});
cleanCanvas.addEventListener('pointermove', (e) => {
  const cl = cleaning;
  if (!cl || !cl.stroke) return;
  cl.stroke.pts.push(cToPage(canvasPos(cleanCanvas, e)));
  drawClean();
});
const endStroke = () => {
  const cl = cleaning;
  if (!cl || !cl.stroke) return;
  cl.opts.strokes.push({ r: cl.stroke.r, pts: cl.stroke.pts.map(([x, y]) => [Math.round(x), Math.round(y)]) });
  cl.stroke = null;
  $('clean-undo-stroke').hidden = false;
  scheduleClean();
};
cleanCanvas.addEventListener('pointerup', endStroke);
cleanCanvas.addEventListener('pointercancel', endStroke);

document.querySelectorAll('#clean .chip[data-opt]').forEach((c) => {
  c.onclick = () => {
    const k = c.dataset.opt;
    cleaning.opts[k] = !cleaning.opts[k];
    c.classList.toggle('on', cleaning.opts[k]);
    scheduleClean();
  };
});
$('clean-eraser').onclick = () => {
  cleaning.eraser = !cleaning.eraser;
  $('clean-eraser').classList.toggle('on', cleaning.eraser);
  $('clean-status').textContent = cleaning.eraser ? 'Eraser on: rub over a mark with your finger.' : 'Eraser off.';
};
$('clean-undo-stroke').onclick = () => {
  cleaning.opts.strokes.pop();
  $('clean-undo-stroke').hidden = cleaning.opts.strokes.length === 0;
  scheduleClean();
};
$('clean-before').onpointerdown = (e) => { e.preventDefault(); drawClean(true); };
$('clean-before').onpointerup = $('clean-before').onpointerleave = $('clean-before').onpointercancel = () => drawClean(false);

$('clean-cancel').onclick = () => closeClean(false).catch(fail);
$('clean-keep').onclick = () => closeClean(true).catch(fail);

async function closeClean(keep) {
  const cl = cleaning;
  if (!cl) return;
  if (keep) {
    clearTimeout(cleanTimer);
    if (!cl.result || JSON.stringify(cl.result.opts) !== JSON.stringify(cl.opts)) {
      busy('Cleaning…');
      await runClean();
    }
    const p = cl.page;
    p.clean = hasClean(cl.opts) ? cl.result.opts : null;
    p.cleaned = p.clean ? cl.result.cleaned : null;
    p.out = cl.result.out;
    persist();
  }
  if (cl.preview) releaseImage(cl.preview);
  if (cl.before) releaseImage(cl.before);
  cleaning = null;
  busy(null);
  await openEdit(cl.page, false);
}

$('clean-claude').onclick = async () => {
  const cl = cleaning;
  const key = pref.get('scannerCode', '');
  if (!key) {
    if (confirm('Find marks needs the Examplr password. Add it in Settings first?\n\nOpen Settings now?')) openSettings('clean');
    return;
  }
  try {
    busy('Claude is looking for marks…');
    // The Examplr server gets a small copy (long side 1568 px); Claude Haiku 5.5 there, about R0.01 per page.
    const s = Math.min(1, 1568 / Math.max(cl.baseImg.width, cl.baseImg.height));
    const c = canvasFrom(cl.baseImg);
    const small = document.createElement('canvas');
    small.width = Math.round(cl.baseImg.width * s); small.height = Math.round(cl.baseImg.height * s);
    small.getContext('2d').drawImage(c, 0, 0, small.width, small.height);
    const jpeg = await toBlob(small, 'image/jpeg', 0.82);
    c.width = c.height = 0;
    const { findMarks } = await import('./marks.js');
    const marks = await findMarks(key, jpeg, small.width, small.height);
    small.width = small.height = 0;
    if (cleaning !== cl) return;
    const k = 1 / s;
    cl.opts.boxes = marks.map((m) => ({
      kind: m.kind, label: m.label,
      box: [m.box.x1 * k, m.box.y1 * k, m.box.x2 * k, m.box.y2 * k],
      on: m.kind !== 'signature', // signatures are kept unless you tap them
    }));
    busy(null);
    toast(marks.length ? `Claude found ${marks.length} mark${marks.length > 1 ? 's' : ''}. Tap a box to keep or remove it.` : 'Claude found no handwriting, fingers or stains.', 4500);
    drawClean();
    scheduleClean();
  } catch (err) { fail(err); }
};

// ---------- settings ----------
let settingsFrom = 'home';
async function openSettings(from) {
  settingsFrom = from || 'home';
  $('set-key').value = pref.get('scannerCode', '');
  $('set-key').type = 'password';
  show('settings');
  $('set-model').textContent = 'Checking…';
  try {
    $('set-model').textContent = (await mlJob('cached')) ? 'Downloaded (works offline).' : 'Not downloaded yet. It downloads the first time you tap Flatten (about 32 MB).';
  } catch { $('set-model').textContent = 'Unknown.'; }
}
$('btn-settings').onclick = () => openSettings('home');
$('set-show').onclick = () => { $('set-key').type = $('set-key').type === 'password' ? 'text' : 'password'; };
$('set-save').onclick = () => {
  const v = $('set-key').value.trim();
  if (v) pref.set('scannerCode', v); else pref.del('scannerCode');
  pref.del('claudeKey'); // the old direct-to-Claude key is no longer used
  toast(v ? 'Password saved on this phone.' : 'Password removed.');
  closeSettings();
};
$('set-back').onclick = () => closeSettings();
$('set-model-delete').onclick = async () => {
  try { await caches.delete('ps-models-v1'); toast('Flattening model removed from this phone.'); openSettings(settingsFrom); } catch (err) { fail(err); }
};
function closeSettings() {
  if (settingsFrom === 'clean' && cleaning) show('clean'); else { show('home'); renderHome(); }
}

// ---------- PDF ----------
let pdfFile = null, pdfUrl = null;
$('btn-pdf').onclick = async () => {
  try {
    busy('Making the PDF…');
    const pages = [];
    for (const p of state.pages) {
      if (p.filter === 'bw') {
        const d = await blobPixels(p.out);
        pages.push({ kind: 'bw', rgba: d.data, width: d.width, height: d.height, wPt: p.pt[0], hPt: p.pt[1] });
      } else {
        pages.push({ kind: 'jpeg', bytes: new Uint8Array(await p.out.arrayBuffer()), wPt: p.pt[0], hPt: p.pt[1] });
      }
    }
    const title = (state.title || defaultTitle()).trim();
    const bytes = await window.PdfBuild.buildPdf(window.PDFLib, pages, { title });
    const name = title.replace(/[\\/:*?"<>|]+/g, '-').slice(0, 80) + '.pdf';
    pdfFile = new File([bytes], name, { type: 'application/pdf' });
    if (pdfUrl) URL.revokeObjectURL(pdfUrl);
    pdfUrl = URL.createObjectURL(pdfFile);
    const dl = $('sheet-download'); dl.href = pdfUrl; dl.download = name;
    const kb = bytes.length / 1024;
    $('sheet-info').textContent = `${name} · ${state.pages.length} page${state.pages.length > 1 ? 's' : ''} · ${kb > 1024 ? (kb / 1024).toFixed(1) + ' MB' : Math.round(kb) + ' KB'}`;
    $('sheet-share').hidden = !(navigator.canShare && navigator.canShare({ files: [pdfFile] }));
    busy(null);
    $('sheet').hidden = false;
  } catch (err) { fail(err); }
};
$('sheet-share').onclick = async () => {
  try { await navigator.share({ files: [pdfFile], title: pdfFile.name }); } catch (err) {
    if (err.name !== 'AbortError') toast('Sharing did not work. Use Download PDF.');
  }
};
$('sheet-close').onclick = () => { $('sheet').hidden = true; };
$('sheet').onclick = (e) => { if (e.target === $('sheet')) $('sheet').hidden = true; };

// ---------- install tip ----------
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
if (!standalone && /iPhone|iPad|iPod/.test(navigator.userAgent) && pref.get('tipDone') !== '1') $('install-tip').hidden = false;
$('tip-close').onclick = () => { $('install-tip').hidden = true; pref.set('tipDone', '1'); };

// ---------- start ----------
(async () => {
  try {
    const d = await loadDraft();
    if (d && Array.isArray(d.pages)) {
      state.pages = d.pages.filter((p) => p.out && p.base && p.photo);
      state.title = d.title || '';
    }
  } catch (err) { console.warn('Could not load saved pages', err); }
  renderHome();
  try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch { /* ignore */ }
})();
engineReady.catch((err) => toast('The scanner engine did not load: ' + err.message, 6000));

// ---------- updates ----------
// The version number must match VERSION in sw.js. Settings shows it, so FG can see which version runs.
const APP_VERSION = 8;
$('set-version').textContent = `Version ${APP_VERSION}`;
if ('serviceWorker' in navigator) {
  const hadController = !!navigator.serviceWorker.controller;
  let reloading = false;
  // A new version took over: reload once so the new files are used now, not on the next opening.
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return;
    if (cropping || cleaning || batch || !$('busy').hidden) { toast('A new version is ready. It loads the next time you open the app.', 4000); return; }
    reloading = true;
    location.reload();
  });
  navigator.serviceWorker.register('sw.js').then((reg) => {
    // An app brought back from the background does not check by itself; ask each time it is shown.
    document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
  }).catch(console.warn);
}
