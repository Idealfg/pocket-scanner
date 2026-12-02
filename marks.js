/* Pocket Scanner – "Find marks": asks Claude (Haiku 5.5) where the handwriting, signatures,
 * fingers and stains are on a page. Claude only returns boxes; the phone removes the marks.
 * The Claude SDK (vendor/claude.js) loads only when this button is used.
 */
const MODEL = 'claude-haiku-5-5';

function prompt(w, h) {
  return `This image is a photo of one document page, ${w} x ${h} pixels.
Find marks that were added to the page after it was printed:
- handwriting: pen or pencil notes, ticks, crosses, underlines, circles, scribbles
- signature: a handwritten signature or initials
- finger: fingers, thumbs or hands holding the page
- stain: coffee rings, spills, smudges, dirt
Do not mark anything that is part of the printed document: printed text, printed lines, tables, logos, stamps, photos.
For each mark give a tight box in pixel coordinates of this image (x1, y1 = top-left corner; x2, y2 = bottom-right corner) and a short label.
Return an empty list if there are no such marks.`;
}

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
export async function findMarks(apiKey, jpeg, w, h) {
  const { Anthropic, zodOutputFormat, z } = await import('./vendor/claude.js');
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 2 });
  const Mark = z.object({
    kind: z.enum(['handwriting', 'signature', 'finger', 'stain']),
    label: z.string(),
    box: z.object({ x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number() }),
  });
  const Marks = z.object({ marks: z.array(Mark) });
  let response;
  try {
    response = await client.messages.parse({
      model: MODEL,
      max_tokens: 4000,
      output_config: { effort: 'low', format: zodOutputFormat(Marks) },
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: await toBase64(jpeg) } },
          { type: 'text', text: prompt(w, h) },
        ],
      }],
    });
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) throw new Error('Claude did not accept the key. Check it in Settings.');
    if (err instanceof Anthropic.PermissionDeniedError) throw new Error('This Claude key may not use this model.');
    if (err instanceof Anthropic.RateLimitError) throw new Error('Claude is busy or the credits ran out. Try again later.');
    if (err instanceof Anthropic.APIConnectionError) throw new Error('No connection to Claude. Check your signal.');
    if (err instanceof Anthropic.APIError) throw new Error(`Claude error ${err.status}: ${err.message}`);
    throw err;
  }
  if (response.stop_reason === 'refusal') throw new Error('Claude declined to look at this page.');
  return (response.parsed_output && response.parsed_output.marks) || [];
}
