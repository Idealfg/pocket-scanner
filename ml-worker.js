/* Pocket Scanner – AI model worker. Runs the free UVDoc page-flattening model on the phone
 * (ONNX Runtime Web, WebAssembly, one thread). The model files download once and are kept in
 * the browser's Cache Storage, so later use works offline.
 */
importScripts('vendor/ort/ort.wasm.min.js');

ort.env.wasm.wasmPaths = new URL('vendor/ort/', self.location.href).href;
ort.env.wasm.numThreads = 1; // GitHub Pages cannot turn on shared memory; one thread also saves memory
ort.env.wasm.proxy = false;

const CACHE = 'ps-models-v1';
const FILES = [
  { url: 'models/UVDoc_grid.onnx', size: 242890 },
  { url: 'models/UVDoc_grid.onnx.data', size: 31588352 },
];
const TOTAL = FILES.reduce((s, f) => s + f.size, 0);
let session = null;

/** Read a file from the cache, or download it (reporting progress) and keep it. */
async function getBytes(file, done, report) {
  const cache = await caches.open(CACHE);
  const url = new URL(file.url, self.location.href).href;
  let res = await cache.match(url);
  if (res) { report(done + file.size); return new Uint8Array(await res.arrayBuffer()); }
  res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  const reader = res.body.getReader();
  const parts = []; let got = 0;
  for (;;) {
    const { done: end, value } = await reader.read();
    if (end) break;
    parts.push(value); got += value.length;
    report(done + got);
  }
  const bytes = new Uint8Array(got);
  let o = 0; for (const p of parts) { bytes.set(p, o); o += p.length; }
  await cache.put(url, new Response(bytes, { headers: { 'content-type': 'application/octet-stream' } }));
  return bytes;
}

async function load(id) {
  if (session) return session;
  let last = 0;
  const report = (n) => {
    const pct = Math.min(100, Math.round((n / TOTAL) * 100));
    if (pct !== last) { last = pct; self.postMessage({ id, progress: pct }); }
  };
  const model = await getBytes(FILES[0], 0, report);
  const data = await getBytes(FILES[1], FILES[0].size, report);
  session = await ort.InferenceSession.create(model, {
    executionProviders: ['wasm'],
    externalData: [{ path: 'UVDoc_grid.onnx.data', data }],
  });
  return session;
}

async function isCached() {
  const cache = await caches.open(CACHE);
  for (const f of FILES) if (!(await cache.match(new URL(f.url, self.location.href).href))) return false;
  return true;
}

self.onmessage = async (e) => {
  const { id, op } = e.data;
  try {
    let result, transfer = [];
    if (op === 'cached') {
      result = await isCached();
    } else if (op === 'uvdoc') {
      const s = await load(id);
      const input = new ort.Tensor('float32', e.data.input, [1, 3, 720, 496]);
      const out = await s.run({ [s.inputNames[0]]: input });
      const grid = new Float32Array(out[s.outputNames[0]].data);
      result = grid; transfer = [grid.buffer];
    } else {
      throw new Error('Unknown job: ' + op);
    }
    self.postMessage({ id, ok: true, result }, transfer);
  } catch (err) {
    self.postMessage({ id, ok: false, error: String((err && err.message) || err) });
  }
};
