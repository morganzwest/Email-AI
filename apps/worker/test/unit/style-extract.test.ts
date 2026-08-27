/**
 * Manifest task 4.1: statistics reproduce hand-computed values on the fixture
 * corpus. Models mis-report their own style, which is exactly why these are
 * measured rather than asked for.
 */
import { describe, expect, it } from 'vitest';
import {
  classifyGreeting,
  classifyOpeningMove,
  classifySignoff,
  extractBlock,
  extractQuantitative,
  sampleEvenly,
  selectCorpus,
  splitSentences,
  words,
  type SentMessage,
} from '../../src/style/extract.ts';

function message(body: string, overrides: Partial<SentMessage> = {}): SentMessage {
  return {
    id: Math.random().toString(16).slice(2),
    body,
    recipientClass: 'internal',
    subject: 'Re: something',
    sentAt: new Date('2026-08-20T10:00:00Z'),
    parentReceivedAt: null,
    quoteRatio: 0,
    isForward: false,
    ...overrides,
  };
}

describe('greeting classification', () => {
  it.each([
    ['Hi Sam,\n\nBody', 'hi_first'],
    ['Hello Sam,\n\nBody', 'hello_first'],
    ['Dear Sam,\n\nBody', 'dear_first'],
    ['Dear Mr Okafor,\n\nBody', 'dear_title_last'],
    ['Morning,\n\nBody', 'morning'],
    ['Sam,\n\nBody', 'name_only'],
    ['Just sending the figures.', 'none'],
  ])('classifies %j as %s', (body, expected) => {
    expect(classifyGreeting(body)).toBe(expected);
  });
});

describe('sign-off classification', () => {
  it.each([
    ['Body\n\nMany thanks', 'many_thanks'],
    ['Body\n\nKind regards', 'kind_regards'],
    ['Body\n\nBest regards', 'best_regards'],
    ['Body\n\nRegards', 'regards'],
    ['Body\n\nThanks', 'thanks'],
    ['Body\n\nCheers', 'cheers'],
    ['Body\n\nSpeak soon', 'speak_soon'],
    ['Body with no closing at all', 'none'],
  ])('classifies %j as %s', (body, expected) => {
    expect(classifySignoff(body)).toBe(expected);
  });

  it('prefers the more specific pattern', () => {
    expect(classifySignoff('Body\n\nMany thanks')).not.toBe('thanks');
  });
});

describe('opening move', () => {
  it('detects a pleasantry', () => {
    expect(classifyOpeningMove('Hi Sam,\n\nHope you are well. Here are the figures.')).toBe(
      'pleasantry',
    );
  });

  it('detects an acknowledgement', () => {
    expect(classifyOpeningMove('Hi Sam,\n\nThanks for flagging that. I will look.')).toBe(
      'acknowledgement',
    );
  });

  it('defaults to substance', () => {
    expect(classifyOpeningMove('Hi Sam,\n\nThe delivery is confirmed for Thursday.')).toBe(
      'substance',
    );
  });
});

describe('tokenisation', () => {
  it('counts hyphenated and apostrophised words as one', () => {
    expect(words("don't re-run it")).toEqual(["don't", 're-run', 'it']);
  });

  it('splits sentences on terminal punctuation followed by a capital', () => {
    expect(splitSentences('One thing. Two things! Three? Yes.')).toHaveLength(4);
  });

  it('does not split on a decimal point', () => {
    expect(splitSentences('The total is 4.5 million pounds.')).toHaveLength(1);
  });
});

describe('extractBlock', () => {
  it('reproduces hand-computed counts on a small corpus', () => {
    const corpus = [
      message('Hi Sam,\n\nThe figures are attached.\n\nThanks'),
      message("Hi Jo,\n\nI don't think that's right. Please check.\n\nThanks"),
      message('Hi Ali,\n\nApproved.\n\nThanks'),
    ];
    const block = extractBlock(corpus);

    expect(block.n).toBe(3);
    expect(block.greeting_distribution.hi_first).toBe(1);
    expect(block.signoff_distribution.thanks).toBe(1);
    // 7 + 10 + 4 = 21 words across three messages, counting the greeting and
    // sign-off lines, which is what the drafting targets are compared against.
    expect(block.mean_words).toBeCloseTo(21 / 3, 2);
    // "don't" and "that's" are two contractions in 21 words.
    expect(block.contraction_rate).toBeCloseTo((2 / 21) * 100, 2);
    // "Please" is the one directive.
    expect(block.directive_rate).toBeGreaterThan(0);
  });

  it('reports zeroes rather than NaN for an empty corpus', () => {
    const block = extractBlock([]);
    expect(block.n).toBe(0);
    expect(block.mean_words).toBe(0);
    expect(block.contraction_rate).toBe(0);
    expect(block.median_reply_minutes).toBeNull();
  });

  it('measures reply latency only where a parent is known', () => {
    const block = extractBlock([
      message('Hi,\n\nOn it.\n\nThanks', {
        parentReceivedAt: new Date('2026-08-20T09:00:00Z'),
      }),
      message('Hi,\n\nAlso on it.\n\nThanks', {
        parentReceivedAt: new Date('2026-08-20T09:30:00Z'),
      }),
    ]);
    expect(block.median_reply_minutes).toBe(45);
  });

  it('counts a message with two or more list lines as using bullets', () => {
    const block = extractBlock([message('Hi,\n\n- one\n- two\n\nThanks')]);
    expect(block.bullet_message_rate).toBe(1);
  });
});

describe('extractQuantitative', () => {
  it('omits a recipient class with too few samples to generalise from', () => {
    const corpus = [
      ...Array.from({ length: 12 }, () => message('Hi,\n\nInternal note here.\n\nThanks')),
      message('Hi,\n\nOne external note.\n\nKind regards', { recipientClass: 'external_client' }),
    ];
    const q = extractQuantitative(corpus);
    expect(q.by_recipient_class.internal?.n).toBe(12);
    expect(q.by_recipient_class.external_client).toBeUndefined();
    expect(q.overall.n).toBe(13);
  });
});

describe('selectCorpus', () => {
  it('drops one-word replies', () => {
    expect(selectCorpus([message('Thanks')])).toHaveLength(0);
  });

  it('drops a forward with almost no added text', () => {
    expect(
      selectCorpus([message('FYI, see below please have a look', { isForward: true })]),
    ).toHaveLength(0);
  });

  it('keeps a forward with real added text', () => {
    const body =
      'Passing this on. '.repeat(4) +
      'It needs a decision from you before Friday afternoon at the latest.';
    expect(selectCorpus([message(body, { isForward: true })])).toHaveLength(1);
  });

  it('drops a message that is almost entirely quoted', () => {
    expect(
      selectCorpus([
        message('A reasonably long body that would otherwise qualify for the corpus.', {
          quoteRatio: 0.9,
        }),
      ]),
    ).toHaveLength(0);
  });
});

describe('sampleEvenly', () => {
  it('returns everything when under the cap', () => {
    expect(sampleEvenly([1, 2, 3], 10)).toEqual([1, 2, 3]);
  });

  it('spreads the sample across the whole range rather than taking a prefix', () => {
    const sample = sampleEvenly(Array.from({ length: 100 }, (_v, i) => i), 5);
    expect(sample).toHaveLength(5);
    expect(sample[0]).toBe(0);
    expect(sample[4]).toBeGreaterThan(70);
  });
});
