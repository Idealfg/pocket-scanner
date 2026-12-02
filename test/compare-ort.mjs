// Compare the model's grid from ONNX Runtime for Node and for Web (WASM) on the same input.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
const req = createRequire(path.resolve(process.argv[3]) + '/');
const ortNode = req('onnxruntime-node');
const ortWeb = req('onnxruntime-web');
const model = fs.readFileSync(path.resolve(process.argv[2]));
const data = fs.readFileSync(path.resolve(process.argv[2]) + '.data');
const input = new Float32Array(3 * 720 * 496);
for (let i = 0; i < input.length; i++) input[i] = 0.85 + 0.1 * Math.sin(i / 997); // paper-like input with texture
const a = await ortNode.InferenceSession.create(path.resolve(process.argv[2]));
ortWeb.env.wasm.numThreads = 1;
const b = await ortWeb.InferenceSession.create(model, { executionProviders: ['wasm'], externalData: [{ path: 'UVDoc_grid.onnx.data', data }] });
const ra = (await a.run({ [a.inputNames[0]]: new ortNode.Tensor('float32', input, [1, 3, 720, 496]) }))[a.outputNames[0]].data;
const rb = (await b.run({ [b.inputNames[0]]: new ortWeb.Tensor('float32', input, [1, 3, 720, 496]) }))[b.outputNames[0]].data;
let max = 0; for (let i = 0; i < ra.length; i++) max = Math.max(max, Math.abs(ra[i] - rb[i]));
console.log('grid values', ra.length, 'max difference node vs web:', max.toExponential(2));
