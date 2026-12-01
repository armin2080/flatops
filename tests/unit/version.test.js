import { describe, it, expect } from 'vitest';
import {
  EXTRACTION_VERSION, isStaleExtraction,
} from '../../tgcloud/lib/receipts/version.js';

describe('isStaleExtraction', () => {
  it('treats pre-versioning rows as stale', () => {
    // Receipts stored before the version column existed have no value at all.
    expect(isStaleExtraction(null)).toBe(true);
    expect(isStaleExtraction(undefined)).toBe(true);
    expect(isStaleExtraction(NaN)).toBe(true);
  });

  it('treats older versions as stale', () => {
    expect(isStaleExtraction(EXTRACTION_VERSION - 1)).toBe(true);
    expect(isStaleExtraction(1)).toBe(EXTRACTION_VERSION > 1);
  });

  it('treats the current version as fresh', () => {
    expect(isStaleExtraction(EXTRACTION_VERSION)).toBe(false);
  });

  it('treats a newer stored version as fresh', () => {
    // Can happen after a rollback; the rows are not outdated in a harmful way.
    expect(isStaleExtraction(EXTRACTION_VERSION + 1)).toBe(false);
  });
});
