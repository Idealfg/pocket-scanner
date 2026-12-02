/* Pocket Scanner – main app (screens, camera input, crop handles, PDF export). */
import { loadDraft, saveDraft, clearDraft } from './store.js';

const $ = (id) => document.getElementById(id);
const MAX_PHOTO = 4096; // longest side kept from a camera photo (iPhone 12 MP photos stay full size; canvas limit is 16.7 MP)
const FILTER_NAMES = {
  magic: 'Magic', noshadow: 'No shadow', original: 'Original', lighten: 'Lighten', gray: 'Grey', bw: 'B&W',
};
const FILTER_ORDER = ['magic', 'noshadow', 'original', 'lighten', 'gray', 'bw'];

const pref = {
  get(k, d) { try { return localStorage.getItem('ps.' + k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('ps.' + k, v); } catch { /* private mode */ } },
};

// ---------- state ----------
const state = {
  title: '',
  pages: [], // { id, photo: Blob, photoW, photoH, corners, size, rotation, filter, base: Blob, out: Blob, pt: [w,h] }
};
let editing = null; // { page, isNew, baseImg (ImageData) }
let cropping = null; // { page, isNew, img: HTMLImageElement, corners, auto }

// ---------- worker ----------
const worker = new Worker('scan-worker.js');
let jobSeq = 0;
const jobs = new Map();
worker.onmessage = (e) => {
  const { id, ok, result, error } = e.data;
  const j = jobs.get(id); jobs.delete(id);
  if (!j) return;
  ok ? j.resolve(result) : j.reject(new Error(error));
};
worker.onerror = (e) => { for (const j of jobs.values()) j.reject(new Error(e.message || 'Scanner engine failed')); jobs.clear(); };
function job(op, payload = {}, transfer = []) {
  const id = ++jobSeq;
  return new Promise((resolve, reject) => {
    jobs.set(id, { resolve, reject });
    worker.postMessage({ id, op, ...payload }, transfer);
  });
}
const engineReady = job('warmup');

// ---------- small helpers ----------
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
function show(screen) {
  document.querySelectorAll('.screen').forEach((s) => s.classList.toggle('active', s.id === screen));
}
function busy(msg) { $('busy-msg').textContent = msg; $('busy').hidden = !msg; }
let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}
function fail(err) {
  console.error(err);
  busy(null);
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

// ---------- persistence (the current document survives app restarts) ----------
let saveTimer;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => saveDraft({ title: state.title, pages: state.pages }).catch(console.warn), 300);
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
  $('btn-camera').lastChild.textContent = has ? ' Add page' : ' Take photo';
  $('doc-title').value = state.title;
  state.pages.forEach((p, i) => {
    let url = thumbUrls.get(p.out);
    if (!url) { url = URL.createObjectURL(p.out); thumbUrls.set(p.out, url); }
    const b = document.createElement('button');
    b.className = 'page-tile';
    b.innerHTML = `<img alt=""><span>Page ${i + 1}</span>`;
    b.querySelector('img').src = url;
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

$('in-camera').onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    busy('Finding the page…');
    const ph = await preparePhoto(file);
    const page = {
      id: uid(), ...ph, size: pref.get('size', 'a4'), rotation: 0, filter: pref.get('filter', 'magic'),
    };
    await openCrop(page, true);
  } catch (err) { fail(err); }
};

$('in-photos').onchange = async (e) => {
  const files = [...e.target.files];
  if (!files.length) return;
  try {
    for (let i = 0; i < files.length; i++) {
      busy(`Scanning picture ${i + 1} of ${files.length}…`);
      const ph = await preparePhoto(files[i]);
      const page = { id: uid(), ...ph, size: pref.get('size', 'a4'), rotation: 0, filter: pref.get('filter', 'magic') };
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

/** Straighten + filter a page from its photo. Fills page.base, page.out, page.pt. */
async function processPage(page) {
  await engineReady;
  const img = await loadImage(page.photo);
  const full = pixels(img, MAX_PHOTO);
  releaseImage(img);
  const k = full.width / page.photoW; // 1 unless the canvas had to shrink
  const r = await job('process', {
    img: plain(full), corners: page.corners.map(([x, y]) => [x * k, y * k]),
    size: page.size, rotation: page.rotation, filter: page.filter,
  }, [full.data.buffer]);
  page.base = await encode(r.base, 'base');
  page.out = await encode(r.out, page.filter);
  page.pt = r.pt;
  if (page.rotation % 180) page.pt = [r.pt[1], r.pt[0]];
  return r.base;
}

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
  cropping = { page, isNew, img, corners: page.corners.map((p) => p.slice()), auto };
  $('crop-msg').textContent = auto && !auto.found
    ? 'No page edges found. Drag the corners.'
    : 'Drag the corners to the page edges';
  document.querySelectorAll('#size-seg button').forEach((b) => b.classList.toggle('on', b.dataset.size === page.size));
  show('crop');
  requestAnimationFrame(drawCrop);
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

function pointerPos(e) { const r = cropCanvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }
cropCanvas.addEventListener('pointerdown', (e) => {
  if (!cropping) return;
  const p = pointerPos(e);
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
  const [x, y] = pointerPos(e);
  cropping.corners[drag.i] = toPhoto([x + drag.dx, y + drag.dy]);
  drawCrop();
});
const endDrag = () => { if (drag) { drag = null; drawCrop(); } };
cropCanvas.addEventListener('pointerup', endDrag);
cropCanvas.addEventListener('pointercancel', endDrag);
window.addEventListener('resize', () => cropping && drawCrop());

document.querySelectorAll('#size-seg button').forEach((b) => {
  b.onclick = () => {
    cropping.page.size = b.dataset.size; pref.set('size', b.dataset.size);
    document.querySelectorAll('#size-seg button').forEach((x) => x.classList.toggle('on', x === b));
  };
});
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
  const { page, isNew } = cropping;
  page.corners = cropping.corners;
  releaseImage(cropping.img); cropping = null;
  try {
    busy('Straightening the page…');
    const base = await processPage(page);
    if (isNew) {
      state.pages.push(page);
      if (!state.title) state.title = defaultTitle();
    }
    persist();
    busy(null);
    await openEdit(page, isNew, base);
  } catch (err) { fail(err); show('home'); renderHome(); }
};

// ---------- edit screen ----------
let editUrl;
async function openEdit(page, isNew, baseImg) {
  if (!baseImg) {
    const img = await loadImage(page.base);
    baseImg = pixels(img, 4000);
    releaseImage(img);
  }
  editing = { page, isNew, baseImg };
  $('edit-title').textContent = `Page ${state.pages.indexOf(page) + 1} of ${state.pages.length}`;
  setEditImage(page.out);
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
  const base = editing.baseImg;
  const copy = new Uint8ClampedArray(base.data);
  const prev = await job('previews', { img: { width: base.width, height: base.height, data: copy }, width: 128 }, [copy.buffer]);
  for (const f of FILTER_ORDER) {
    const c = tiles[f], p = prev[f];
    const src = canvasFrom(p);
    const ctx = c.getContext('2d');
    const s = Math.min(c.width / p.width, c.height / p.height);
    const w = p.width * s, h = p.height * s;
    ctx.drawImage(src, (c.width - w) / 2, (c.height - h) / 2, w, h);
    src.width = src.height = 0;
  }
}

async function chooseFilter(f) {
  const page = editing.page;
  if (page.filter === f) return;
  busy('Applying filter…');
  const base = editing.baseImg;
  const copy = new Uint8ClampedArray(base.data);
  const out = await job('filter', { img: { width: base.width, height: base.height, data: copy }, filter: f }, [copy.buffer]);
  page.filter = f; pref.set('filter', f);
  page.out = await encode(out, f);
  persist();
  setEditImage(page.out);
  document.querySelectorAll('.filter').forEach((b, i) => b.classList.toggle('on', FILTER_ORDER[i] === f));
  busy(null);
}

$('edit-done').onclick = () => { editing = null; show('home'); renderHome(); };
$('edit-crop').onclick = () => { const p = editing.page; editing = null; openCrop(p, false).catch(fail); };
$('edit-rotate').onclick = async () => {
  try {
    const p = editing.page;
    p.rotation = (p.rotation + 90) % 360;
    busy('Rotating…');
    const base = await processPage(p);
    persist();
    busy(null);
    await openEdit(p, false, base);
  } catch (err) { fail(err); }
};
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

// ---------- PDF ----------
let pdfFile = null, pdfUrl = null;
$('btn-pdf').onclick = async () => {
  try {
    busy('Making the PDF…');
    const pages = [];
    for (const p of state.pages) {
      if (p.filter === 'bw') {
        const img = await loadImage(p.out);
        const d = pixels(img, 5000);
        releaseImage(img);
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
    if (d && Array.isArray(d.pages)) { state.pages = d.pages.filter((p) => p.out && p.base && p.photo); state.title = d.title || ''; }
  } catch (err) { console.warn('Could not load saved pages', err); }
  renderHome();
  try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch { /* ignore */ }
})();
engineReady.catch((err) => toast('The scanner engine did not load: ' + err.message, 6000));

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(console.warn);
