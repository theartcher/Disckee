// Requests to MusicBrainz that survive its busy moments. It regularly refuses
// a large share of all requests with a 503 ("currently busy") and asks clients
// to wait a second and try again, so one refusal says nothing about the next try.
// Shared by /add (in the browser) and the scripts in the deploy. No imports,
// so Node can run it as-is.

/** An answer that trying again won't change, or the last one when we gave up. */
export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, url: string) {
    super(`${new URL(url).host} answered ${status} for ${new URL(url).pathname}`);
    this.status = status;
  }
}

// MusicBrainz asks every client for at most one request per second.
const spacing = 1100;
let nextSlot = 0;

/** Pauses between tries, on top of the spacing. The last one repeats. */
const pauses = [500, 1000, 2000, 3000, 4000, 6000];

/** One try gets this long to answer: a stuck request would otherwise hang for minutes. */
const tryTimeout = 10_000;

function sleep(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();
    const stop = () => {
      clearTimeout(timer);
      reject(signal!.reason as Error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal?.addEventListener('abort', stop, { once: true });
  });
}

/** Waits for this request's turn. The turn is claimed right away, so two at once don't share one. */
function turn(signal?: AbortSignal) {
  const start = Math.max(Date.now(), nextSlot);
  nextSlot = start + spacing;
  return sleep(start - Date.now(), signal);
}

async function tryOnce<T>(url: string, headers: Record<string, string>, timeout: number, signal?: AbortSignal): Promise<T> {
  // By hand instead of AbortSignal.any, which older iPhones don't have.
  const controller = new AbortController();
  const stop = () => controller.abort(signal?.reason);
  const timer = setTimeout(() => controller.abort(new Error(`${new URL(url).host} took too long to answer`)), timeout);
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const response = await fetch(url, { headers: { Accept: 'application/json', ...headers }, signal: controller.signal });
    if (!response.ok) throw new HttpError(response.status, url);
    return (await response.json()) as T;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
  }
}

interface Options {
  headers?: Record<string, string>;
  /** Cancels the request, also while it waits. */
  signal?: AbortSignal;
  /** How long to keep trying in total, in milliseconds. 0 for a single try. */
  patience: number;
  /** Called every time a try failed and another one follows. */
  onRetry?: () => void;
}

/** Gets JSON from MusicBrainz, trying again while it's busy, slow or unreachable. */
export async function getPatiently<T>(url: string, { headers = {}, signal, patience, onRetry }: Options): Promise<T> {
  const deadline = Date.now() + patience;
  for (let attempt = 0; ; attempt++) {
    await turn(signal);
    try {
      return await tryOnce<T>(url, headers, Math.min(tryTimeout, Math.max(5000, deadline - Date.now())), signal);
    } catch (error) {
      signal?.throwIfAborted();
      // Anything else (404, 400) is a real answer.
      if (error instanceof HttpError && error.status !== 429 && error.status < 500) throw error;
      const pause = pauses[Math.min(attempt, pauses.length - 1)];
      if (Date.now() + pause + spacing >= deadline) throw error;
      onRetry?.();
      await sleep(pause, signal);
    }
  }
}
