// timeout.js — bound how long a provider call may take.
//
// The runtime gives an invocation a limited time budget, and a provider can hang
// (a text-only model handed an image, a stalled gateway, a rate-limit that never
// resolves). Without a bound, one slow model blocks everything after it and the
// user sees a bot that simply never answers.
//
// `Promise.race` is used rather than an abort signal because the platform's
// `fetch` is not guaranteed to honour one; the underlying request is discarded
// when the isolate ends.

/**
 * Reject with a descriptive error if `promise` has not settled within `ms`.
 *
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} label used in the error message, e.g. "model foo".
 * @returns {Promise<T>}
 * @template T
 */
export function withTimeout(promise, ms, label) {
  if (!Number.isFinite(ms) || ms <= 0) return promise;

  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label || 'request'} timed out after ${Math.round(ms / 1000)}s`));
    }, ms);
  });

  return Promise.race([promise, guard]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
