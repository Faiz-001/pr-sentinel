/** Sleep that wakes early (rejecting) if the signal aborts, so a kill is never delayed by a backoff. */
export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(signal.reason ?? new Error('aborted'));
      },
      { once: true },
    );
  });
}

/** True for rate limits, overloads and network blips. Never for 4xx caller errors. */
export function isTransient(err) {
  const status = err?.status ?? err?.code;
  if ([408, 425, 429, 500, 502, 503, 504].includes(Number(status))) return true;
  if (err?.retryable) return true;
  return /UNAVAILABLE|RESOURCE_EXHAUSTED|overloaded|fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i.test(
    String(err?.message ?? ''),
  );
}

/**
 * Exponential backoff with jitter. Aborts immediately if `signal` fires.
 * onRetry({ attempt, delayMs, error }) is called before each wait (used for tracing).
 */
export async function retry(fn, { retries = 3, baseMs = 500, maxMs = 8000, signal, onRetry, shouldRetry = isTransient } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (error) {
      if (signal?.aborted) throw error;
      if (attempt >= retries || !shouldRetry(error)) throw error;
      const delayMs = Math.min(maxMs, baseMs * 2 ** attempt) + Math.floor(Math.random() * 250);
      onRetry?.({ attempt: attempt + 1, delayMs, error: String(error?.message ?? error) });
      await sleep(delayMs, signal);
    }
  }
}
