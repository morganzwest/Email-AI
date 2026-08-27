/** Manifest 11 and 9.4. Assembly, sanitising, and post-validation. */
import { describe, expect, it } from 'vitest';
import {
  assembleDraftHtml,
  bodyTextToHtml,
  findInjectionPoint,
  sanitiseSignature,
  validateDraft,
  type DraftValidationInput,
} from '../../src/draft/assemble.ts';

describe('bodyTextToHtml', () => {
  it('turns blank-line-separated blocks into paragraphs', () => {
    expect(bodyTextToHtml('One.\n\nTwo.')).toBe('<p>One.</p><p>Two.</p>');
  });

  it('turns a block of "- " lines into a list', () => {
    expect(bodyTextToHtml('- a\n- b')).toBe('<ul><li>a</li><li>b</li></ul>');
  });

  it('escapes markup in the generated text', () => {
    expect(bodyTextToHtml('5 < 6 & "quoted"')).toContain('&lt; 6 &amp; &quot;quoted&quot;');
  });
});

describe('findInjectionPoint', () => {
  it('prefers divRplyFwdMsg', () => {
    const html = '<body><p>x</p><div id="divRplyFwdMsg">quote</div></body>';
    expect(findInjectionPoint(html)).toBe(html.indexOf('<div id="divRplyFwdMsg"'));
  });

  it('falls back to a top-level rule', () => {
    const html = '<body><p>x</p><hr><p>quoted</p></body>';
    expect(findInjectionPoint(html)).toBe(html.indexOf('<hr>'));
  });

  it('falls back to the first blockquote', () => {
    const html = '<body><p>x</p><blockquote>quoted</blockquote></body>';
    expect(findInjectionPoint(html)).toBe(html.indexOf('<blockquote>'));
  });

  it('falls back to just before the body close', () => {
    const html = '<html><body><p>x</p></body></html>';
    expect(findInjectionPoint(html)).toBe(html.indexOf('</body>'));
  });
});

describe('assembleDraftHtml', () => {
  it('inserts above the quote and never overwrites it', () => {
    const reply = '<html><body><p></p><div id="divRplyFwdMsg">ORIGINAL</div></body></html>';
    const html = assembleDraftHtml({
      replyHtml: reply,
      generatedBody: 'Confirmed, Thursday works.',
      signatureHtml: '<p>Jane</p>',
    });
    expect(html).toContain('ORIGINAL');
    expect(html.indexOf('Confirmed, Thursday works.')).toBeLessThan(html.indexOf('ORIGINAL'));
    expect(html).toContain('Jane');
  });
});

describe('sanitiseSignature', () => {
  it('removes scripts and event handlers', () => {
    const dirty = '<p onclick="steal()">Jane</p><script>steal()</script>';
    const clean = sanitiseSignature(dirty);
    expect(clean).not.toContain('script');
    expect(clean).not.toContain('onclick');
    expect(clean).toContain('Jane');
  });

  it('keeps an https image but drops a non-image data URI', () => {
    const clean = sanitiseSignature(
      '<img src="https://cdn.example.com/logo.png"><img src="data:text/html;base64,PHNjcmlwdD4=">',
    );
    expect(clean).toContain('https://cdn.example.com/logo.png');
    expect(clean).not.toContain('text/html');
  });

  it('keeps a small inline png', () => {
    const png = `data:image/png;base64,${'A'.repeat(100)}`;
    expect(sanitiseSignature(`<img src="${png}">`)).toContain('image/png');
  });

  it('drops an oversized inline image', () => {
    const png = `data:image/png;base64,${'A'.repeat(200_000)}`;
    expect(sanitiseSignature(`<img src="${png}">`)).not.toContain('image/png');
  });

  it('strips a javascript: link', () => {
    expect(sanitiseSignature('<a href="javascript:alert(1)">x</a>')).not.toContain('javascript:');
  });
});

describe('validateDraft', () => {
  const good: DraftValidationInput = {
    output: {
      body: 'Hi Sam,\n\nThursday works and I will bring the revised figures with me.\n\nThanks',
      gaps: [],
      confidence: 0.8,
      flags: [],
    },
    targetWords: 16,
    greeting: 'Hi {first}',
    signoff: 'Thanks',
    threadText: 'Can we move the review to Thursday?',
  };

  it('accepts a compliant draft', () => {
    expect(validateDraft(good).ok).toBe(true);
  });

  it('rejects a draft far off the word target', () => {
    const result = validateDraft({ ...good, targetWords: 200 });
    expect(result.ok).toBe(false);
    expect(result.failures.join(' ')).toContain('word count');
  });

  it('rejects a mismatched greeting', () => {
    const result = validateDraft({ ...good, greeting: 'Dear {first}' });
    expect(result.failures.join(' ')).toContain('greeting');
  });

  it('rejects a mismatched sign-off', () => {
    const result = validateDraft({ ...good, signoff: 'Kind regards' });
    expect(result.failures.join(' ')).toContain('sign-off');
  });

  it('rejects a gap marker with no matching gaps entry', () => {
    const result = validateDraft({
      ...good,
      output: {
        ...good.output,
        body: 'Hi Sam,\n\nThursday works, and the figure is [[needs: revised total]] as discussed.\n\nThanks',
      },
    });
    expect(result.failures.join(' ')).toContain('gap marker');
  });

  it('accepts a gap marker that is declared', () => {
    const result = validateDraft({
      ...good,
      targetWords: 14,
      output: {
        ...good.output,
        body: 'Hi Sam,\n\nThursday works and the figure is [[needs: revised total]].\n\nThanks',
        gaps: [{ marker: '[[needs: revised total]]', description: 'revised total' }],
      },
    });
    expect(result.ok).toBe(true);
  });

  it('rejects a link that never appeared in the thread', () => {
    const result = validateDraft({
      ...good,
      output: {
        ...good.output,
        body: 'Hi Sam,\n\nThursday works, see https://evil.example.com for the figures now.\n\nThanks',
      },
    });
    expect(result.failures.join(' ')).toContain('link not present');
  });

  it('rejects a body carrying its own signature block', () => {
    const result = validateDraft({
      ...good,
      targetWords: 18,
      output: {
        ...good.output,
        body: 'Hi Sam,\n\nThursday works and I will bring the figures.\n\nThanks\n--\nJane Smith',
      },
    });
    expect(result.failures.join(' ')).toContain('signature block');
  });
});
