/**
 * Deterministic stand-in for the local embedding model (#893): a signed hashed
 * bag of content words beside a shared background component. No model, no
 * network, no randomness.
 *
 * Two texts score `BACKGROUND + (1 - BACKGROUND) * overlap`. Like a real model,
 * unrelated texts are not at zero; the value is chosen so that texts sharing no
 * word stay under the search floor (0.3) and a few shared words clear it.
 *
 * It has its own stop-word list on purpose: the fixtures must not move when
 * production tokenisation changes.
 */

const DIMENSIONS = 1024;
const BACKGROUND = 0.2;
/** Slot 0 carries the background, slot 1 stands for a text with no content word. */
const RESERVED = 2;

const STOP = new Set(
  (
    'a an and any are as at be been but by can did do does for from had has have how i if in into ' +
    'is it its me my no not of on or our shall should so than that the their them then there these ' +
    'they this those to us was we were what when where which who whom why will with would you your'
  ).split(' '),
);

function stem(word: string): string {
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 5 && word.endsWith('ing')) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith('ed')) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

export function fakeEmbedding(text: string): Float32Array {
  const counts = new Map<string, number>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 2 || STOP.has(raw)) continue;
    const word = stem(raw);
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  const vector = new Float32Array(DIMENSIONS);
  for (const [word, n] of counts) {
    const h = fnv1a(word);
    vector[RESERVED + (h % (DIMENSIONS - RESERVED))] +=
      (h & 0x80000000 ? -1 : 1) * (1 + Math.log(n));
  }
  let norm = Math.hypot(...vector);
  if (norm === 0) {
    vector[1] = 1;
    norm = 1;
  }
  const scale = Math.sqrt(1 - BACKGROUND) / norm;
  for (let i = 1; i < vector.length; i++) vector[i] *= scale;
  vector[0] = Math.sqrt(BACKGROUND);
  return vector;
}

/** The part of `@huggingface/transformers` the memory bridge uses. */
export function fakeTransformers(): {
  pipeline: () => Promise<(text: string) => Promise<{ data: Float32Array }>>;
} {
  return { pipeline: async () => async (text: string) => ({ data: fakeEmbedding(text) }) };
}
