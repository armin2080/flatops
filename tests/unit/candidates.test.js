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

describe('bestCandidate — reconciliation must beat a clean-looking wrong answer', () => {
  function attemptWithOrphans({ totalCents, items, orphans = 0, adjustments = [] }) {
    const built = attempt({ totalCents, items, adjustments });
    let flagged = 0;
    for (const item of built.items) {
      if (flagged < orphans) {
        item.isUnmatched = true;
        flagged += 1;
      }
    }
    return built;
  }

  it('prefers an exact parse with flagged lines over a wrong parse with none', () => {
    // Production case: the model produced a clean-looking 25,88 against a printed
    // 30,35 (nothing flagged), while the deterministic parse reconciled exactly
    // but had to flag three unmatched lines. Picking the model silently lost
    // 4,47 EUR — the exact parse must win.
    // Deterministic: every euro accounted for (sums to 3035) but three lines
    // could not be named. Model: sums to 2588 with nothing flagged.
    const deterministic = toCandidate(
      attemptWithOrphans({ totalCents: 3035, items: [1500, 1000, 535], orphans: 3 }),
      'deterministic',
    );
    const model = toCandidate(
      attemptWithOrphans({ totalCents: 3035, items: [2588], orphans: 0 }),
      'model',
    );

    const best = bestCandidate([model, deterministic]);
    expect(best.source).toBe('deterministic');
    expect(best.result.items.reduce((s, i) => s + i.lineTotalCents, 0)).toBe(3035);
  });

  it('prefers the exact parse even when it has more flagged lines', () => {
    const exactWithOrphans = toCandidate(
      attemptWithOrphans({ totalCents: 1000, items: [600, 400], orphans: 2 }),
      'deterministic',
    );
    const inexactClean = toCandidate(
      attemptWithOrphans({ totalCents: 1000, items: [800], orphans: 0 }),
      'model',
    );
    expect(bestCandidate([inexactClean, exactWithOrphans]).source).toBe('deterministic');
  });

  it('among exact parses, prefers the one with fewer flagged lines', () => {
    const fewOrphans = toCandidate(attemptWithOrphans({ totalCents: 1000, items: [600, 400], orphans: 1 }), 'deterministic');
    const manyOrphans = toCandidate(attemptWithOrphans({ totalCents: 1000, items: [600, 400], orphans: 2 }), 'deterministic-reread');
    expect(bestCandidate([manyOrphans, fewOrphans]).source).toBe('deterministic');
    expect(bestCandidate([fewOrphans, manyOrphans]).source).toBe('deterministic');
  });

  it('among inexact parses, prefers the closer one', () => {
    const close = toCandidate(attemptWithOrphans({ totalCents: 1000, items: [970] }), 'deterministic');
    const far = toCandidate(attemptWithOrphans({ totalCents: 1000, items: [800] }), 'model');
    expect(bestCandidate([far, close]).source).toBe('deterministic');
  });
});
