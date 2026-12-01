import { describe, it, expect } from 'vitest';
import { isLikelyVision, sortByVisionLikelihood } from '../../tgcloud/lib/integrations/vision.js';

describe('isLikelyVision', () => {
  it('flags natively multimodal families', () => {
    for (const id of [
      'qwen3-omni-30b-a3b-instruct',
      'gemma-4-31b-it',
      'mistral-large-4-1t-a52b',
      'meta-llama/llama-4-scout-17b-16e-instruct',
      'qwen2.5-vl-7b',
      'gpt-4o-mini',
      'pixtral-large',
    ]) {
      expect(isLikelyVision(id)).toBe(true);
    }
  });

  it('flags the model proven to work for receipts here', () => {
    expect(isLikelyVision('qwen3.8-27b')).toBe(true);
  });

  it('does not flag text-only families', () => {
    for (const id of [
      'deepseek-v4-flash-0731',
      'glm-5.3',
      'qwen3-coder-next',
      'qwen3-30b-a3b-instruct-2507',
      'eurollm-22b-instruct-2512',
      'meta-llama-3.1-8b-instruct',
    ]) {
      expect(isLikelyVision(id)).toBe(false);
    }
  });

  it('is safe for odd input', () => {
    expect(isLikelyVision(null)).toBe(false);
    expect(isLikelyVision(undefined)).toBe(false);
    expect(isLikelyVision('')).toBe(false);
  });
});

describe('sortByVisionLikelihood', () => {
  it('puts vision-capable models first without dropping any', () => {
    const ids = ['glm-5.3', 'qwen3-omni-30b-a3b-instruct', 'deepseek-v4-flash-0731', 'gemma-4-31b-it'];
    const sorted = sortByVisionLikelihood(ids);
    expect(sorted).toHaveLength(4);
    expect(sorted.slice(0, 2).every((id) => isLikelyVision(id))).toBe(true);
    expect(sorted.slice(2).every((id) => !isLikelyVision(id))).toBe(true);
  });

  it('does not mutate the input', () => {
    const ids = ['b', 'a'];
    sortByVisionLikelihood(ids);
    expect(ids).toEqual(['b', 'a']);
  });
});
