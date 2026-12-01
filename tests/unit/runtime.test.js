import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { canEnforceTimeout, withTimeout, elapsedMs } from '../../tgcloud/lib/integrations/runtime.js';

describe('canEnforceTimeout', () => {
  it('reports whether this runtime has a timer', () => {
    // Under Node (tests) setTimeout exists; on Telegram Serverless it does not.
    expect(canEnforceTimeout()).toBe(typeof setTimeout === 'function');
  });
});

describe('withTimeout — runtime WITH a timer (Node)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('resolves with the value when it settles in time', async () => {
    await expect(withTimeout(Promise.resolve('ok'), 1000, 'call')).resolves.toBe('ok');
  });

  it('rejects with a descriptive message when the promise hangs', async () => {
    const guarded = withTimeout(new Promise(() => {}), 5000, 'model foo');
    const assertion = expect(guarded).rejects.toThrow('model foo timed out after 5s');
    await vi.advanceTimersByTimeAsync(5000);
    await assertion;
  });

  it('propagates a rejection from the wrapped promise', async () => {
    await expect(withTimeout(Promise.reject(new Error('boom')), 1000, 'call'))
      .rejects.toThrow('boom');
  });

  it('passes through when no budget is given', async () => {
    await expect(withTimeout(Promise.resolve(7), 0, 'call')).resolves.toBe(7);
    await expect(withTimeout(Promise.resolve(8), undefined, 'call')).resolves.toBe(8);
  });
});

describe('withTimeout — runtime WITHOUT a timer (Telegram Serverless)', () => {
  it('passes the promise through unchanged instead of throwing', async () => {
    // The isolate has no setTimeout. Calling one there crashed every
    // /testmodel run with "setTimeout is not defined", so the helper must
    // degrade to a no-op rather than assume a timer exists.
    const savedSetTimeout = globalThis.setTimeout;
    const savedClearTimeout = globalThis.clearTimeout;
    // @ts-expect-error — simulate the isolate
    delete globalThis.setTimeout;
    // @ts-expect-error — simulate the isolate
    delete globalThis.clearTimeout;

    try {
      expect(canEnforceTimeout()).toBe(false);
      await expect(withTimeout(Promise.resolve('still works'), 1000, 'call'))
        .resolves.toBe('still works');
      await expect(withTimeout(Promise.reject(new Error('boom')), 1000, 'call'))
        .rejects.toThrow('boom');
    } finally {
      globalThis.setTimeout = savedSetTimeout;
      globalThis.clearTimeout = savedClearTimeout;
    }
  });
});

describe('elapsedMs', () => {
  it('measures elapsed time with the Date clock', () => {
    const start = Date.now() - 250;
    const ms = elapsedMs(start);
    expect(ms).toBeGreaterThanOrEqual(250);
    expect(ms).toBeLessThan(5000);
  });
});
