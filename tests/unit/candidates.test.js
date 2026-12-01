import { describe, it, expect } from 'vitest';
import {
  toCandidate, bestCandidate, isReconciled, attemptOffset,
} from '../../tgcloud/lib/receipts/candidates.js';

function attempt({ totalCents, items, adjustments = [] }) {
  return {
    ok: true,
    totalCents,
    items: items.map((cents) => ({ lineTotalCents: cents })),
    adjustments: adjustments.map((cents) => ({ amountCents: cents, kind: 'pfand' })),
  };
}

describe('toCandidate', () => {
  it('computes the absolute offset from the printed total', () => {
    const c = toCandidate(attempt({ totalCents: 1000, items: [600, 400] }), 'deterministic');
    expect(c.off).toBe(0);
    expect(isReconciled(c)).toBe(true);
  });

  it('rejects failed or empty attempts', () => {
    expect(toCandidate({ ok: false }, 'model')).toBeNull();
    expect(toCandidate(attempt({ totalCents: 1000, items: [] }), 'model')).toBeNull();
    expect(toCandidate(null, 'model')).toBeNull();
  });

  it('counts adjustments as part of the sum', () => {
    const c = toCandidate(attempt({ totalCents: 500, items: [500], adjustments: [25] }), 'deterministic');
    expect(c.off).toBe(25);
  });
});

describe('attemptOffset', () => {
  it('is signed, so an overshoot and an undershoot differ', () => {
    // offset = printed − calculated
    expect(attemptOffset(attempt({ totalCents: 1000, items: [900] }))).toBe(100);
    expect(attemptOffset(attempt({ totalCents: 900, items: [1000] }))).toBe(-100);
  });
});

describe('bestCandidate', () => {
  it('picks the attempt closest to the printed total', () => {
    const deterministic = toCandidate(attempt({ totalCents: 3035, items: [2883], adjustments: [125] }), 'deterministic');
    const model = toCandidate(attempt({ totalCents: 3035, items: [2638], adjustments: [25] }), 'model');
    const best = bestCandidate([model, deterministic]);
    expect(best.source).toBe('deterministic');
  });

  it('never lets a worse model parse win (production regression)', () => {
    // The reported bug: the model produced 26,63 against a printed 30,35 while the
    // deterministic parse was off by only 0,27. The model must not win.
    const deterministic = toCandidate(attempt({ totalCents: 3035, items: [3008] }), 'deterministic');
    const model = toCandidate(attempt({ totalCents: 3035, items: [2663] }), 'model');
    expect(bestCandidate([model, deterministic]).source).toBe('deterministic');
  });

  it('prefers a reconciled attempt regardless of order', () => {
    const off = toCandidate(attempt({ totalCents: 1000, items: [900] }), 'deterministic');
    const exact = toCandidate(attempt({ totalCents: 1000, items: [1000] }), 'model');
    expect(bestCandidate([off, exact]).source).toBe('model');
    expect(bestCandidate([exact, off]).source).toBe('model');
  });

  it('prefers the deterministic attempt on a tie', () => {
    const det = toCandidate(attempt({ totalCents: 1000, items: [900] }), 'deterministic');
    const mod = toCandidate(attempt({ totalCents: 1000, items: [1100] }), 'model');
    expect(bestCandidate([mod, det]).source).toBe('deterministic');
    expect(bestCandidate([det, mod]).source).toBe('deterministic');
  });

  it('returns null when nothing is usable', () => {
    expect(bestCandidate([])).toBeNull();
    expect(bestCandidate([null, null])).toBeNull();
  });
});
