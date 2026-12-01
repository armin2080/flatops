// runtime.js — what the Telegram Serverless V8 isolate actually provides.
//
// Verified on the platform (see docs/tgcloud-sdk.md): the isolate has `Promise`
// and `Date`, but **no `setTimeout`**, **no `AbortSignal`/`AbortController`**, and
// **no `performance`**.
//
// That has two consequences worth knowing before writing async code here:
//
//   1. A timeout CANNOT be implemented in user code. There is no timer to race
//      against and no way to abort an in-flight request. A provider that never
//      answers holds the invocation until the platform's own limit ends it.
//   2. The only lever is therefore how much work one invocation does. Keep the
//      number of outbound calls per update small, and let a hung call cost one
//      step rather than a whole batch.
//
// This module exists so the constraint is discoverable instead of rediscovered
// by shipping a crash: `withTimeout` previously used `setTimeout` and every
// `/testmodel` call failed with "setTimeout is not defined".

/**
 * Can this runtime enforce a timeout? Always false on Telegram Serverless.
 * Kept as a function so callers can branch without duplicating the check.
 */
export function canEnforceTimeout() {
  return typeof setTimeout === 'function';
}

/**
 * Run `promise`, rejecting if it has not settled within `ms`.
 *
 * On a runtime without `setTimeout` there is no way to bound the wait, so the
 * promise is returned unchanged. Callers must not rely on the bound holding —
 * design for few calls per invocation instead.
 *
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} label used in the error message, e.g. "model foo".
 * @returns {Promise<T>}
 * @template T
 */
export function withTimeout(promise, ms, label) {
  if (!Number.isFinite(ms) || ms <= 0) return promise;
  if (!canEnforceTimeout()) return promise;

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

/**
 * Measure elapsed wall-clock time. `Date.now()` is the only clock available.
 */
export function elapsedMs(startedAt) {
  return Date.now() - startedAt;
}
