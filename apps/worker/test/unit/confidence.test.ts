/** Manifest task 3.5: table-driven tests over all branches. */
import { describe, expect, it } from 'vitest';
import { finalFolderConfidence, vectorShortcutConfidence } from '../../src/pipeline/confidence.ts';

const base = {
  llmConfidence: 0.8,
  vectorTopFolderId: 'f1',
  vectorTopScore: 0.7,
  chosenFolderId: 'f1',
  senderPurityForChosen: null,
  senderNForChosen: 0,
};

describe('finalFolderConfidence', () => {
  it('rewards agreement between the model and the vector top folder', () => {
    const r = finalFolderConfidence(base);
    expect(r.agreement).toBe(true);
    expect(r.confidence).toBe(0.87);
  });

  it('penalises disagreement', () => {
    const r = finalFolderConfidence({ ...base, vectorTopFolderId: 'f2' });
    expect(r.agreement).toBe(false);
    expect(r.confidence).toBe(0.68);
  });

  it('adds a bonus for a pure sender with enough history', () => {
    expect(
      finalFolderConfidence({ ...base, senderPurityForChosen: 0.9, senderNForChosen: 12 })
        .confidence,
    ).toBe(0.92);
  });

  it('penalises a sender that rarely lands in the chosen folder', () => {
    expect(
      finalFolderConfidence({ ...base, senderPurityForChosen: 0.1, senderNForChosen: 12 })
        .confidence,
    ).toBe(0.77);
  });

  it('ignores sender purity below the minimum sample', () => {
    expect(
      finalFolderConfidence({ ...base, senderPurityForChosen: 0.99, senderNForChosen: 4 })
        .confidence,
    ).toBe(0.87);
  });

  it('penalises a message that looks like nothing in the mailbox', () => {
    expect(finalFolderConfidence({ ...base, vectorTopScore: 0.3 }).confidence).toBe(0.82);
  });

  it('never exceeds the ceiling', () => {
    expect(
      finalFolderConfidence({
        ...base,
        llmConfidence: 1,
        senderPurityForChosen: 1,
        senderNForChosen: 50,
      }).confidence,
    ).toBe(0.99);
  });

  it('never goes below zero', () => {
    expect(
      finalFolderConfidence({
        ...base,
        llmConfidence: 0,
        vectorTopFolderId: 'f2',
        vectorTopScore: 0,
        senderPurityForChosen: 0,
        senderNForChosen: 10,
      }).confidence,
    ).toBe(0);
  });
});

describe('vectorShortcutConfidence', () => {
  it('maps the shortcut threshold into the documented band', () => {
    expect(vectorShortcutConfidence(0.82)).toBe(0.914);
    expect(vectorShortcutConfidence(1)).toBe(0.93);
  });

  it('is capped at 0.93 however strong the match', () => {
    expect(vectorShortcutConfidence(5)).toBe(0.93);
  });
});
