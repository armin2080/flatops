// candidates.js — choosing between several extraction attempts.
//
// A receipt can be read and parsed more than once (deterministically from the
// transcription, or reconstructed by the model). Those attempts disagree, so we
// need a rule that is both simple and safe:
//
//   pick the attempt whose lines come closest to the PRINTED grand total.
//
// The printed total is the receipt's own arithmetic, so agreement with it is the
// only objective signal available. On a tie we prefer the deterministic attempt,
// because its amounts are copied out of the printed text rather than
// reconstructed by a model.
//
// Pure module — no `sdk`.

import { discrepancyCents } from './reconcile.js';

/**
 * How far an attempt's lines are from its printed total (signed cents).
 */
export function attemptOffset(result) {
  if (!result || !result.ok) return null;
  return discrepancyCents(result.totalCents, result.items, result.adjustments);
}

/**
 * Wrap an attempt with its absolute offset, or null if it is unusable.
 */
export function toCandidate(result, source) {
  if (!result || !result.ok) return null;
  if (!Array.isArray(result.items) || result.items.length === 0) return null;
  const off = attemptOffset(result);
  if (off === null) return null;
  // Lines whose amount could not be matched to a product name. Amount
  // conservation means such an attempt still reconciles, so the offset alone no
  // longer distinguishes a good parse from a poor one — the orphan count does.
  const orphans = result.items.filter((i) => i && i.isUnmatched).length;
  return { result, source, off: Math.abs(off), orphans };
}

/**
 * Is this attempt usable and does it match the printed total exactly?
 */
export function isReconciled(candidate) {
  return Boolean(candidate) && candidate.off === 0;
}

/**
 * The best candidate.
 *
 * Priority, in order:
 *   1. it reconciles exactly with the printed total (off === 0);
 *   2. it has the fewest unmatched lines;
 *   3. it came from the deterministic parse.
 *
 * Reconciliation must dominate. A parse that loses money is always worse than
 * one that preserves every euro, even if the preserving parse had to flag some
 * lines as unmatched — flagging is honest, losing money is not.
 */
export function bestCandidate(candidates) {
  let best = null;
  for (const c of candidates || []) {
    if (!c) continue;
    if (!best) {
      best = c;
      continue;
    }

    // 1. An exact reconciliation always wins over an inexact one.
    const cExact = c.off === 0;
    const bestExact = best.off === 0;
    if (cExact !== bestExact) {
      if (cExact) best = c;
      continue;
    }

    // 2. Fewer unmatched lines is better.
    if ((c.orphans || 0) < (best.orphans || 0)) {
      best = c;
      continue;
    }
    if ((c.orphans || 0) > (best.orphans || 0)) continue;

    // 3. Closer to the printed total.
    if (c.off < best.off) {
      best = c;
      continue;
    }

    // 4. Deterministic over model.
    if (c.off === best.off && isDeterministic(c) && !isDeterministic(best)) {
      best = c;
    }
  }
  return best;
}

function isDeterministic(candidate) {
  return typeof candidate.source === 'string' && candidate.source.startsWith('deterministic');
}
