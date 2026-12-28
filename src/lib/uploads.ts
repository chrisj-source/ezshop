/**
 * Photos arrive one per request (web/photos.js `send`), so a dropped signal
 * costs one photo and not the batch. Two things follow from that, both held in
 * memory because this is one process and both only matter for a few minutes:
 *
 *  - a photo sent again because the answer got lost must not be filed twice;
 *  - twenty photos picked together are one line in the notes, not twenty.
 */
const KEEP_MS = 30 * 60 * 1000;
const WAIT_MS = 15 * 1000;

interface Sent { at: number; answer: Promise<unknown> }
const sent = new Map<string, Sent>();
const batches = new Map<string, { at: number; noteId: number; count: number }>();

const sweeper = setInterval(() => {
  const old = Date.now() - KEEP_MS;
  for (const [k, v] of sent) if (v.at < old) sent.delete(k);
  for (const [k, v] of batches) if (v.at < old) batches.delete(k);
}, 60_000);
sweeper.unref();

const worked = (a: unknown): boolean => !!a && typeof a === 'object' && (a as { ok?: unknown }).ok === true;

/** A client-made id from the query string, or null when absent or malformed. */
export function uploadId(v: unknown): string | null {
  return typeof v === 'string' && /^[a-z0-9-]{8,64}$/i.test(v) ? v : null;
}

/**
 * Run `file` once per key. A repeat gets the first answer; if the first failed,
 * or is stuck on a connection that died, the repeat does the work itself.
 */
export async function onceOnly(key: string | null, file: () => Promise<unknown>, skip: () => void): Promise<unknown> {
  if (!key) return file();
  const prior = sent.get(key);
  if (prior) {
    let t: NodeJS.Timeout | undefined;
    const a = await Promise.race([
      prior.answer.catch(() => null),
      new Promise(r => { t = setTimeout(() => r(null), WAIT_MS); })
    ]);
    clearTimeout(t);
    if (worked(a)) { skip(); return a; }
  }
  const answer = file();
  const mine: Sent = { at: Date.now(), answer };
  sent.set(key, mine);
  try {
    const a = await answer;
    if (!worked(a) && sent.get(key) === mine) sent.delete(key);
    return a;
  } catch (e) {
    if (sent.get(key) === mine) sent.delete(key);
    throw e;
  }
}

/** The note a batch already wrote, so the next photo can add to its count. */
export function batchNote(key: string | null): { noteId: number; count: number } | null {
  return key ? batches.get(key) ?? null : null;
}
export function keepBatchNote(key: string | null, noteId: number, count: number): void {
  if (key) batches.set(key, { at: Date.now(), noteId, count });
}
