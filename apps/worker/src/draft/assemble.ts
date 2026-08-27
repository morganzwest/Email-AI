/**
 * Manifest section 11. Draft assembly and the signature sanitiser.
 *
 * createReply returns Outlook's own HTML with the quoted original already in
 * the body. We never overwrite it: the generated text and the signature are
 * injected immediately above the quote fence, which is what keeps the reply
 * attached to the thread in the recipient's client.
 */
import sanitizeHtml from 'sanitize-html';
import { DRAFT_WORD_TOLERANCE, wordCount, type DraftOutput } from '@mailtriage/contracts';

/** Manifest 11.2. */
export const SIGNATURE_SANITISE: sanitizeHtml.IOptions = {
  allowedTags: [
    'p',
    'div',
    'span',
    'br',
    'strong',
    'b',
    'em',
    'i',
    'u',
    'a',
    'img',
    'table',
    'tbody',
    'tr',
    'td',
    'hr',
    'font',
  ],
  allowedAttributes: {
    '*': ['style'],
    a: ['href', 'target'],
    img: ['src', 'alt', 'width', 'height'],
    td: ['width', 'align', 'valign'],
    font: ['color', 'size', 'face'],
  },
  allowedSchemes: ['https', 'mailto', 'tel', 'data'],
  allowedStyles: {
    '*': {
      color: [/^#[0-9a-f]{3,8}$/i, /^rgb\(/],
      'font-size': [/^\d{1,2}(px|pt|em)$/],
      'font-family': [/^[\w\s,'"-]+$/],
      'font-weight': [/^(normal|bold|\d{3})$/],
      'text-align': [/^(left|right|center)$/],
      margin: [/^[\d\s.px%-]+$/],
      padding: [/^[\d\s.px%-]+$/],
    },
  },
  disallowedTagsMode: 'discard',
};

const MAX_DATA_URI_BYTES = 100 * 1024;
const ALLOWED_DATA_MIME = ['image/png', 'image/jpeg'];

/**
 * data: is permitted only for small PNG and JPEG images. Anything else is
 * rejected, not sanitised: an oversized or unexpected data URI in a signature
 * is either a mistake or an attempt to smuggle content.
 */
export function sanitiseSignature(html: string): string {
  const stripped = html.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '');
  const cleaned = sanitizeHtml(stripped, SIGNATURE_SANITISE);
  return cleaned.replace(/src\s*=\s*"(data:[^"]*)"/gi, (match, uri: string) => {
    const header = uri.slice(5, uri.indexOf(','));
    const mime = header.split(';')[0] ?? '';
    if (!ALLOWED_DATA_MIME.includes(mime.toLowerCase())) return 'src=""';
    const payload = uri.slice(uri.indexOf(',') + 1);
    const bytes = Math.floor((payload.length * 3) / 4);
    return bytes > MAX_DATA_URI_BYTES ? 'src=""' : match;
  });
}

/* --- Generated body to HTML ---------------------------------------------- */

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Paragraphs on blank lines, "- " lines to a list (manifest 11.1 step 3). */
export function bodyTextToHtml(text: string): string {
  const blocks = text.split(/\n\s*\n/).filter((b) => b.trim() !== '');
  return blocks
    .map((block) => {
      const lines = block.split('\n').map((l) => l.trim());
      if (lines.every((l) => l.startsWith('- '))) {
        const items = lines.map((l) => `<li>${escapeHtml(l.slice(2))}</li>`).join('');
        return `<ul>${items}</ul>`;
      }
      return `<p>${lines.map(escapeHtml).join('<br>')}</p>`;
    })
    .join('');
}

/* --- Injection ------------------------------------------------------------ */

/**
 * Locates the point above Outlook's quoted original: an element with
 * id="divRplyFwdMsg", then a top-level <hr>, then the first <blockquote>.
 * Falls back to just before </body>.
 */
export function findInjectionPoint(html: string): number {
  const divReply = html.search(/<div[^>]*id\s*=\s*"?divRplyFwdMsg"?/i);
  if (divReply >= 0) return divReply;
  const hr = html.search(/<hr\b/i);
  if (hr >= 0) return hr;
  const blockquote = html.search(/<blockquote\b/i);
  if (blockquote >= 0) return blockquote;
  const bodyClose = html.search(/<\/body>/i);
  if (bodyClose >= 0) return bodyClose;
  return html.length;
}

export function assembleDraftHtml(input: {
  replyHtml: string;
  generatedBody: string;
  signatureHtml: string | null;
}): string {
  const insert = [
    '<div dir="ltr">',
    bodyTextToHtml(input.generatedBody),
    input.signatureHtml ? `<br>${sanitiseSignature(input.signatureHtml)}` : '',
    '</div><br>',
  ].join('');
  const at = findInjectionPoint(input.replyHtml);
  return `${input.replyHtml.slice(0, at)}${insert}${input.replyHtml.slice(at)}`;
}

/* --- Post-validation, manifest 9.4 --------------------------------------- */

export interface DraftValidationInput {
  readonly output: DraftOutput;
  readonly targetWords: number;
  readonly greeting: string;
  readonly signoff: string;
  /** Normalised thread text, used to check nothing was invented verbatim. */
  readonly threadText: string;
}

export interface DraftValidation {
  readonly ok: boolean;
  readonly failures: string[];
}

const GAP_MARKER = /\[\[needs:\s*([^\]]*)\]\]/g;

export function validateDraft(input: DraftValidationInput): DraftValidation {
  const failures: string[] = [];
  const body = input.output.body;

  const words = wordCount(body);
  const low = input.targetWords * (1 - DRAFT_WORD_TOLERANCE);
  const high = input.targetWords * (1 + DRAFT_WORD_TOLERANCE);
  if (words < low || words > high) {
    failures.push(`word count ${words} outside ${Math.round(low)}-${Math.round(high)}`);
  }

  const firstLine = body.split('\n').find((l) => l.trim() !== '')?.trim() ?? '';
  if (input.greeting !== '' && !firstLine.toLowerCase().startsWith(greetingStem(input.greeting))) {
    failures.push('greeting does not match the profile for this recipient class');
  }

  const tail = body
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '')
    .slice(-2)
    .join(' ')
    .toLowerCase();
  if (input.signoff !== '' && !tail.includes(input.signoff.toLowerCase())) {
    failures.push('sign-off does not match the profile for this recipient class');
  }

  const markers = [...body.matchAll(GAP_MARKER)].map((m) => (m[1] ?? '').trim());
  for (const marker of markers) {
    if (!input.output.gaps.some((g) => g.description.trim() === marker || g.marker.includes(marker))) {
      failures.push(`gap marker "${marker}" has no matching gaps entry`);
    }
  }

  // A URL or angle bracket that is not in the thread is either markup leaking
  // out of the model or an invented link.
  for (const url of body.match(/https?:\/\/\S+/g) ?? []) {
    if (!input.threadText.includes(url)) failures.push(`link not present in the thread: ${url}`);
  }
  if (/<[a-z/]/i.test(body)) failures.push('body contains markup');

  // The signature is appended by the system; the model must not write one.
  if (/\n--\s*\n/.test(body)) failures.push('body contains a signature block');

  return { ok: failures.length === 0, failures };
}

function greetingStem(greeting: string): string {
  // "Hi {first}" matches "Hi Sam," without requiring the placeholder to resolve.
  return (greeting.split('{')[0] ?? greeting).trim().toLowerCase();
}
