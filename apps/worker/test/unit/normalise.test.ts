/**
 * Manifest task 2.1 and 13.2.
 *
 * The paired fixtures assert exact equality. That pairing is what stops a
 * normaliser change from silently shifting classification behaviour, so a
 * failure here is a decision to make, not a snapshot to update blindly.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BODY_MAX_CHARS } from '@mailtriage/contracts';
import {
  detectLanguage,
  finaliseWhitespace,
  htmlToText,
  normalise,
  normaliseLines,
  stripBoilerplate,
  stripQuotes,
  stripSignature,
  truncate,
} from '../../src/pipeline/normalise.ts';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures', 'normalise');

function fixturePairs(): { name: string; input: string; expected: string }[] {
  return readdirSync(FIXTURES)
    .filter((f) => f.endsWith('.input.html'))
    .sort()
    .map((file) => {
      const name = file.replace('.input.html', '');
      return {
        name,
        input: readFileSync(join(FIXTURES, file), 'utf8'),
        expected: readFileSync(join(FIXTURES, `${name}.expected.txt`), 'utf8').trimEnd(),
      };
    });
}

describe('paired fixtures', () => {
  for (const pair of fixturePairs()) {
    it(`normalises ${pair.name} exactly`, () => {
      expect(normalise(pair.input, 'html').text).toBe(pair.expected);
    });
  }

  it('covers every fixture in the directory', () => {
    expect(fixturePairs().length).toBeGreaterThanOrEqual(8);
  });
});

describe('step 1, html to text', () => {
  it('drops style and script content entirely', () => {
    const text = htmlToText('<style>.a{color:red}</style><script>alert(1)</script><p>Body</p>');
    expect(text.trim()).toBe('Body');
  });

  it('decodes entities including numeric and hex forms', () => {
    expect(htmlToText('<p>&pound;5 &amp; &#65; &#x42;</p>').trim()).toBe('£5 & A B');
  });

  it('never leaves a tag behind, even on malformed markup', () => {
    expect(htmlToText('<p>one<div>two<p>three')).not.toMatch(/<[a-z]/i);
  });
});

describe('step 2, line normalisation', () => {
  it('normalises CRLF and strips zero-width characters', () => {
    expect(normaliseLines('a\r\nb​c')).toBe('a\nbc');
  });

  it('collapses runs of three or more newlines to two', () => {
    expect(normaliseLines('a\n\n\n\n\nb')).toBe('a\n\nb');
  });

  it('right-trims every line', () => {
    expect(normaliseLines('a   \nb\t\t')).toBe('a\nb');
  });
});

describe('step 3, quote stripping', () => {
  it('retains the quoted portion for thread reconstruction', () => {
    const split = stripQuotes('Reply body.\nOn Tuesday, Sam wrote:\nOriginal question?');
    expect(split.kept.trim()).toBe('Reply body.');
    expect(split.quoted).toContain('Original question?');
  });

  it('cuts at the earliest marker when several are present', () => {
    const split = stripQuotes(
      'Answer.\nOn Tuesday, Sam wrote:\nquestion\n-----Original Message-----\nolder',
    );
    expect(split.kept.trim()).toBe('Answer.');
  });

  it('requires three consecutive angle-quoted lines, not one', () => {
    const single = stripQuotes('Body.\n> a single quoted aside\nMore body.');
    expect(single.quoted).toBe('');
  });

  it('needs the From block to be followed by Sent and To lines', () => {
    const notAQuote = stripQuotes('From: the finance team we heard nothing.\nCarry on.');
    expect(notAQuote.quoted).toBe('');
  });

  it('reports the quote depth it found', () => {
    const split = stripQuotes('Body.\n>> a\n>> b\n>> c');
    expect(split.depth).toBe(2);
  });
});

describe('step 4, signature stripping', () => {
  it('cuts at the RFC 3676 delimiter', () => {
    const result = stripSignature('Body text.\n--\nJane Smith\nDirector');
    expect(result.kept.trim()).toBe('Body text.');
    expect(result.detected).toBe(true);
  });

  it('detects a repeated trailing block across three prior bodies', () => {
    const signature = 'Jane Smith\nOperations Director';
    const result = stripSignature(`New message.\n${signature}`, [
      `Older one.\n${signature}`,
      `Older two.\n${signature}`,
      `Older three.\n${signature}`,
    ]);
    expect(result.kept.trim()).toBe('New message.');
    expect(result.detected).toBe(true);
  });

  it('does not guess a signature from fewer than three samples', () => {
    const signature = 'Jane Smith\nOperations Director';
    const result = stripSignature(`New message.\n${signature}`, [`Older.\n${signature}`]);
    expect(result.detected).toBe(false);
  });
});

describe('step 5, boilerplate', () => {
  it('strips a disclaimer from the tail', () => {
    expect(
      stripBoilerplate('Real content.\nThis email and any attachments are confidential.').trim(),
    ).toBe('Real content.');
  });

  it('never strips from the middle', () => {
    const body = 'Sent from my phone earlier, ignore that.\nHere is the actual point.';
    expect(stripBoilerplate(body)).toBe(body);
  });
});

describe('step 6, whitespace', () => {
  it('collapses double spaces but preserves list indentation', () => {
    expect(finaliseWhitespace('a  b\n-  item  one')).toBe('a b\n-  item  one');
  });
});

describe('step 7, language detection', () => {
  it('detects English', () => {
    expect(
      detectLanguage(
        'Please could you confirm that the delivery date works for you and the team this week.',
      ),
    ).toBe('en');
  });

  it('detects French', () => {
    expect(
      detectLanguage(
        'Bonjour, merci pour votre message. Nous vous confirmons la date de la livraison pour la semaine prochaine avec les documents.',
      ),
    ).toBe('fr');
  });

  it('returns null for text too short to judge', () => {
    expect(detectLanguage('Thanks')).toBeNull();
  });
});

describe('step 8, truncation', () => {
  it('leaves short bodies alone', () => {
    expect(truncate('short')).toBe('short');
  });

  it('keeps head and tail with a marker between them', () => {
    const long = `${'Sentence one. '.repeat(600)}`;
    const result = truncate(long);
    expect(result.length).toBeLessThan(long.length);
    expect(result).toContain('[... truncated ...]');
  });

  it('caps a very long body near the configured maximum', () => {
    const result = normalise('word '.repeat(20_000), 'text');
    expect(result.text.length).toBeLessThanOrEqual(BODY_MAX_CHARS + 200);
  });
});

describe('step 9, hashing and observability', () => {
  it('hashes the normalised text, not the raw input', () => {
    const a = normalise('<p>Same body</p>', 'html');
    const b = normalise('<div>Same body</div>', 'html');
    expect(a.hash).toBe(b.hash);
  });

  it('reports what it removed', () => {
    const result = normalise(
      '<p>Body.</p><blockquote><p>quoted history</p></blockquote>',
      'html',
    );
    expect(result.hasQuote).toBe(true);
    expect(result.strippedChars).toBeGreaterThan(0);
  });

  it('estimates tokens without calling a tokeniser', () => {
    const result = normalise('a'.repeat(360), 'text');
    expect(result.tokens).toBe(100);
  });
});

describe('performance', () => {
  it('normalises a 40KB HTML monster in under 50ms', () => {
    const monster = `<html><body>${'<div><p>Paragraph of moderately long text.</p></div>'.repeat(
      900,
    )}</body></html>`;
    expect(monster.length).toBeGreaterThan(40_000);
    const started = performance.now();
    normalise(monster, 'html');
    expect(performance.now() - started).toBeLessThan(50);
  });
});
