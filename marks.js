/* Pocket Scanner – "Find marks": sends one page to the Examplr server (factory on Railway), where
 * Claude Haiku 5.5 finds handwriting, signatures, fingers and stains. The server only returns
 * boxes; the phone removes the marks. The server holds the Claude key; the phone holds only the
 * Examplr password, sent in the x-scanner-code header.
 */
const ENDPOINT = 'https://review.examplr.co.za/api/scanner/marks';

/** Turn a blob into base64 text (no data: prefix). */
function toBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1]);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

/**
 * jpeg: Blob of the page (long side about 1568 px), w/h: its size in pixels.
 * Returns [{ kind, label, box: {x1,y1,x2,y2} }] in the same pixel units.
 */
export async function findMarks(code, jpeg, w, h) {
  let res;
  try {
    res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-scanner-code': code },
      body: JSON.stringify({ image: await toBase64(jpeg), width: Math.round(w), height: Math.round(h) }),
    });
  } catch {
    throw new Error('No connection to the Examplr server. Check your signal.');
  }
  let body = null;
  try { body = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) {
    if (res.status === 401) throw new Error('Wrong Examplr password. Check it in Settings.');
    throw new Error((body && body.error) || `The Examplr server answered ${res.status}.`);
  }
  return (body && Array.isArray(body.marks)) ? body.marks : [];
}
