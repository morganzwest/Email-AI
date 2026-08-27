import { describe, expect, it } from 'vitest';
import { editDistance, wordCount } from '../src/edit-distance.js';

describe('editDistance', () => {
  it('is zero for identical text', () => {
    expect(editDistance('Happy to pick this up.', 'Happy to pick this up.')).toBe(0);
  });

  it('ignores punctuation and case-preserving whitespace changes', () => {
    expect(editDistance('one two three', 'one  two\nthree')).toBe(0);
  });

  it('is one when nothing is shared', () => {
    expect(editDistance('alpha beta', 'gamma delta')).toBe(1);
  });

  it('scales with the proportion of words changed', () => {
    // One word of four replaced.
    expect(editDistance('the quick brown fox', 'the quick brown dog')).toBeCloseTo(0.25, 5);
  });

  it('treats two empty strings as identical', () => {
    expect(editDistance('', '')).toBe(0);
  });

  it('counts words under the same tokenisation', () => {
    expect(wordCount("Don't worry, it's fine.")).toBe(4);
  });
});
