import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { withTimeout } from '../../tgcloud/lib/integrations/timeout.js';

describe('withTimeout', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves with the value when it settles in time', async () => {
    const result = await withTimeout(Promise.resolve('ok'), 1000, 'call');
    expect(result).toBe('ok');
  });

  it('rejects with a descriptive message when the promise hangs', async () => {
    const hang = new Promise(() => {}); // never settles
    const guarded = withTimeout(hang, 5000, 'model foo');
    const assertion = expect(guarded).rejects.toThrow('model foo timed out after 5s');
    await vi.advanceTimersByTimeAsync(5000);
    await assertion;
  });

  it('propagates a rejection from the wrapped promise', async () => {
    await expect(withTimeout(Promise.reject(new Error('boom')), 1000, 'call'))
      .rejects.toThrow('boom');
  });

  it('does not wrap when no timeout is given', async () => {
    // A non-positive or missing budget must behave as a plain promise, so callers
    // can opt out without special-casing.
    await expect(withTimeout(Promise.resolve(7), 0, 'call')).resolves.toBe(7);
    await expect(withTimeout(Promise.resolve(8), undefined, 'call')).resolves.toBe(8);
  });

  it('clears its timer so a fast call does not leave one pending', async () => {
    await withTimeout(Promise.resolve('fast'), 10000, 'call');
    // If the timer were left armed, advancing time would reject an already
    // settled promise chain and surface as an unhandled rejection.
    await vi.advanceTimersByTimeAsync(10000);
    expect(vi.getTimerCount()).toBe(0);
  });
});
