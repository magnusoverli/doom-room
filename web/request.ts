import { appPath } from './paths';

export class RequestError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) { super(message); }
}

/** A progressive catalogue response has exactly two lines. A closed connection
 * after the first is not confirmation that the album is complete. */
async function readPair<T>(response: Response, preview: (value: T) => void): Promise<T> {
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = ''; let shown = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const end = shown ? -1 : value.indexOf('\n');
      if (end < 0) { buffer += value; continue; }
      preview(JSON.parse(buffer + value.slice(0, end)));
      shown = true; buffer = value.slice(end + 1);
    }
    if (shown && buffer.endsWith('\n')) return JSON.parse(buffer);
    throw new RequestError('The rest of the album could not be loaded. Try again.', response.status);
  } finally { reader.releaseLock(); }
}

/** One bounded JSON request; a timeout never implies that a mutation was not committed. */
export async function requestJson<T>(path: string, data?: unknown, timeoutMs = 15_000, signal?: AbortSignal, preview?: (value: T) => void): Promise<T> {
  const response = await fetch(appPath(path), {
    cache: 'no-store', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    ...(data === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json', ...(preview ? { Accept: 'application/x-ndjson' } : {}) }, body: JSON.stringify(data) }),
  });
  if (preview && response.ok && response.headers.get('Content-Type')?.startsWith('application/x-ndjson')) return readPair(response, preview);
  let payload;
  try { payload = await response.json(); }
  catch { throw new RequestError('The server returned an unreadable response. Refresh before trying again.', response.status); }
  if (!response.ok) throw new RequestError(typeof payload?.error === 'string' ? payload.error : 'The request could not be completed.', response.status, payload?.code);
  return payload as T;
}
