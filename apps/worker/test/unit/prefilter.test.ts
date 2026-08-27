/**
 * Manifest task 3.2: each rule firing and each not firing, and the order
 * asserted, because the order is the whole design.
 */
import { describe, expect, it } from 'vitest';
import { runPrefilter, type PrefilterInput } from '../../src/pipeline/prefilter.ts';

function input(overrides: Partial<PrefilterInput> = {}): PrefilterInput {
  return {
    automationMode: 'auto',
    shadowUntil: null,
    receivedAt: new Date('2026-08-20T10:00:00Z'),
    direction: 'inbound',
    messageClass: 'human',
    language: 'en',
    threadAffinity: null,
    addressPurity: null,
    domainPurity: null,
    bulkSignalFolderId: null,
    systemFolderId: null,
    duplicateOf: null,
    ...overrides,
  };
}

describe('R1 shadow mode', () => {
  it('is not a terminator but forces the shadow outcome', () => {
    const result = runPrefilter(
      input({ automationMode: 'shadow', shadowUntil: new Date('2026-09-01T00:00:00Z') }),
    );
    expect(result.decision).toBeNull();
    expect(result.forceShadowOutcome).toBe(true);
  });

  it('stops forcing shadow once the period has passed', () => {
    const result = runPrefilter(
      input({ automationMode: 'shadow', shadowUntil: new Date('2026-08-01T00:00:00Z') }),
    );
    expect(result.forceShadowOutcome).toBe(false);
  });
});

describe('R2 outbound', () => {
  it('terminates and marks the message unroutable', () => {
    const { decision } = runPrefilter(input({ direction: 'outbound' }));
    expect(decision?.rule).toBe('R2');
    expect(decision?.routable).toBe(false);
  });
});

describe('R3 thread affinity', () => {
  it('routes to the thread folder at high confidence', () => {
    const { decision } = runPrefilter(
      input({ threadAffinity: { folderId: 'folder-a', tied: false } }),
    );
    expect(decision?.rule).toBe('R3');
    expect(decision?.folderId).toBe('folder-a');
    expect(decision?.folderConfidence).toBe(0.97);
  });

  it('reduces confidence when two folders hold the thread', () => {
    const { decision } = runPrefilter(
      input({ threadAffinity: { folderId: 'folder-a', tied: true } }),
    );
    expect(decision?.folderConfidence).toBe(0.8);
  });

  it('beats sender purity, which is evaluated later', () => {
    const { decision } = runPrefilter(
      input({
        threadAffinity: { folderId: 'thread-folder', tied: false },
        addressPurity: { folderId: 'sender-folder', n: 100, purity: 1 },
      }),
    );
    expect(decision?.folderId).toBe('thread-folder');
  });
});

describe('R4 and R5 sender purity', () => {
  it('fires on a pure sender address', () => {
    const { decision } = runPrefilter(
      input({ addressPurity: { folderId: 'f', n: 20, purity: 0.95 } }),
    );
    expect(decision?.rule).toBe('R4');
    expect(decision?.folderConfidence).toBe(0.95);
  });

  it('does not fire below the sample minimum', () => {
    const { decision } = runPrefilter(
      input({ addressPurity: { folderId: 'f', n: 19, purity: 1 } }),
    );
    expect(decision).toBeNull();
  });

  it('does not fire below the purity minimum', () => {
    const { decision } = runPrefilter(
      input({ addressPurity: { folderId: 'f', n: 100, purity: 0.94 } }),
    );
    expect(decision).toBeNull();
  });

  it('prefers the address rule over the domain rule', () => {
    const { decision } = runPrefilter(
      input({
        addressPurity: { folderId: 'by-address', n: 20, purity: 0.95 },
        domainPurity: { folderId: 'by-domain', n: 200, purity: 1 },
      }),
    );
    expect(decision?.rule).toBe('R4');
    expect(decision?.folderId).toBe('by-address');
  });

  it('falls through to the domain rule when the address is impure', () => {
    const { decision } = runPrefilter(
      input({ domainPurity: { folderId: 'by-domain', n: 50, purity: 0.99 } }),
    );
    expect(decision?.rule).toBe('R5');
    expect(decision?.folderConfidence).toBe(0.92);
  });
});

describe('R6 bulk inclusion signal', () => {
  it('fires for bulk mail matching a folder signal', () => {
    const { decision } = runPrefilter(
      input({ messageClass: 'bulk', bulkSignalFolderId: 'newsletters' }),
    );
    expect(decision?.rule).toBe('R6');
    expect(decision?.folderConfidence).toBe(0.88);
  });

  it('does not fire for human mail even with a matching folder', () => {
    const { decision } = runPrefilter(
      input({ messageClass: 'human', bulkSignalFolderId: 'newsletters' }),
    );
    expect(decision).toBeNull();
  });
});

describe('R7 calendar and system mail', () => {
  it('suppresses when no system folder is configured', () => {
    const { decision } = runPrefilter(input({ messageClass: 'calendar' }));
    expect(decision?.rule).toBe('R7');
    expect(decision?.outcome).toBe('suppressed');
    expect(decision?.folderId).toBeNull();
  });

  it('routes to the configured system folder when one exists', () => {
    const { decision } = runPrefilter(
      input({ messageClass: 'system', systemFolderId: 'sys' }),
    );
    expect(decision?.folderId).toBe('sys');
  });
});

describe('R8 non-English mail', () => {
  it('sends it to review rather than mishandling it', () => {
    const { decision } = runPrefilter(input({ language: 'fr' }));
    expect(decision?.rule).toBe('R8');
    expect(decision?.outcome).toBe('review');
  });

  it('does not fire when the language is unknown', () => {
    const { decision } = runPrefilter(input({ language: null }));
    expect(decision).toBeNull();
  });
});

describe('R9 duplicates', () => {
  it('copies the prior decision within the window', () => {
    const { decision } = runPrefilter(
      input({
        duplicateOf: {
          folderId: 'newsletters',
          categories: ['News'],
          folderConfidence: 0.9,
          categoryConfidence: 0.8,
          ageDays: 2,
        },
      }),
    );
    expect(decision?.rule).toBe('R9');
    expect(decision?.folderId).toBe('newsletters');
    expect(decision?.categories).toEqual(['News']);
  });

  it('ignores a duplicate older than the window', () => {
    const { decision } = runPrefilter(
      input({
        duplicateOf: {
          folderId: 'newsletters',
          categories: [],
          folderConfidence: 0.9,
          categoryConfidence: 0.8,
          ageDays: 8,
        },
      }),
    );
    expect(decision).toBeNull();
  });
});

describe('cascade', () => {
  it('returns no decision when nothing matches, so stage 2 runs', () => {
    expect(runPrefilter(input()).decision).toBeNull();
  });
});
