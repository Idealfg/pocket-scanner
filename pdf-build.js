/* Pocket Scanner – PDF assembly with pdf-lib (browser and Node).
 * Colour and grey pages: JPEG. Black-and-white pages: 1 bit per pixel, Flate-compressed
 * (about 10x smaller than JPEG for text pages).
 */
(function (root) {
  'use strict';

  /** Pack RGBA pixels into 1-bit rows (1 = white, 0 = black), most significant bit first. */
  function packBits(rgba, w, h) {
    const rowBytes = Math.ceil(w / 8);
    const out = new Uint8Array(rowBytes * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        if (rgba[i] + rgba[i + 1] + rgba[i + 2] >= 384) out[y * rowBytes + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
    return out;
  }

  /**
   * pages: array of
   *   { kind: 'jpeg', bytes: Uint8Array, wPt, hPt }
   *   { kind: 'bw', rgba: Uint8Array|Uint8ClampedArray, width, height, wPt, hPt }
   * Returns Uint8Array with the PDF file.
   */
  async function buildPdf(PDFLib, pages, meta) {
    const { PDFDocument, pushGraphicsState, popGraphicsState, concatTransformationMatrix, drawObject } = PDFLib;
    const pdf = await PDFDocument.create();
    pdf.setTitle(meta.title || 'Scan');
    pdf.setCreator('Pocket Scanner');
    pdf.setProducer('Pocket Scanner (pdf-lib)');
    pdf.setCreationDate(new Date());
    for (const p of pages) {
      const page = pdf.addPage([p.wPt, p.hPt]);
      if (p.kind === 'jpeg') {
        const img = await pdf.embedJpg(p.bytes);
        page.drawImage(img, { x: 0, y: 0, width: p.wPt, height: p.hPt });
      } else {
        const bits = packBits(p.rgba, p.width, p.height);
        const stream = pdf.context.flateStream(bits, {
          Type: 'XObject', Subtype: 'Image', Width: p.width, Height: p.height,
          ColorSpace: 'DeviceGray', BitsPerComponent: 1,
        });
        const ref = pdf.context.register(stream);
        const name = page.node.newXObject('Scan', ref);
        page.pushOperators(
          pushGraphicsState(),
          concatTransformationMatrix(p.wPt, 0, 0, p.hPt, 0, 0),
          drawObject(name),
          popGraphicsState(),
        );
      }
    }
    return pdf.save({ useObjectStreams: true });
  }

  root.PdfBuild = { buildPdf, packBits };
})(typeof self !== 'undefined' ? self : globalThis);
