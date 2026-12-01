// version.js — the extraction pipeline version.
//
// Bump this whenever a change alters how a receipt is read or parsed. Receipts
// store the version that produced their rows, so the Mini App can tell the user
// when it is looking at an outdated extraction instead of silently presenting
// numbers that a fixed pipeline would no longer produce.
//
// This exists because a receipt keeps its stored rows forever: without a version,
// an old extraction is indistinguishable from a brand-new bug.

export const EXTRACTION_VERSION = 3;

/**
 * Human-readable note for the current version, shown when prompting a re-scan.
 */
export const EXTRACTION_VERSION_NOTE =
  'Reading and parsing were improved since this receipt was scanned.';

/**
 * True when a stored receipt predates the current pipeline.
 */
export function isStaleExtraction(storedVersion) {
  const v = Number(storedVersion);
  if (!Number.isFinite(v)) return true; // pre-versioning rows are always stale
  return v < EXTRACTION_VERSION;
}
