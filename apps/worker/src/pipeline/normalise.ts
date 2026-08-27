/**
 * Body normaliser, manifest section 8.1. Nine ordered steps, each a pure
 * function, individually unit tested against paired fixtures.
 *
 * This is the single highest-leverage cost and quality control in the system:
 * everything downstream, embedding, classification and drafting, sees only what
 * this file returns.
 */
import sanitizeHtml from 'sanitize-html';
import {
  BODY_HEAD_CHARS,
  BODY_MAX_CHARS,
  BODY_TAIL_CHARS,
  CHARS_PER_TOKEN,
} from '@mailtriage/contracts';
import { sha256Hex } from '@mailtriage/contracts/crypto';
import { DISCLAIMERS } from '../style/lexicons.ts';

/** Sentinel marking where a <blockquote> began, consumed by step 3. */
const QUOTE_SENTINEL = 'QUOTE';
const TRUNCATION_MARKER = '\n\n[... truncated ...]\n\n';
const SENTENCE_SEARCH_WINDOW = 200;
const MIN_LANGUAGE_DETECT_CHARS = 40;

export interface NormaliseContext {
  /** Prior normalised bodies from the same sender, for signature detection. */
  readonly senderPriorBodies?: readonly string[];
}

export interface NormalisedBody {
  readonly text: string;
  readonly quotedText: string;
  readonly hash: string;
  readonly tokens: number;
  readonly language: string | null;
  readonly hasQuote: boolean;
  readonly quoteDepth: number;
  readonly signatureDetected: boolean;
  readonly strippedChars: number;
}

/* --- Step 1: HTML to text ------------------------------------------------ */

const BLOCK_TAGS = [
  'p',
  'div',
  'tr',
  'table',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ul',
  'ol',
  'section',
  'article',
  'header',
  'footer',
] as const;

/**
 * Never use a regex to strip tags: sanitize-html tokenises properly and is what
 * actually removes markup. The replacements below only insert structure markers
 * before that pass, so that block boundaries, list items and blockquote fences
 * survive into the plain text.
 */
export function htmlToText(html: string): string {
  const structured = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<blockquote\b[^>]*>/gi, `\n${QUOTE_SENTINEL}\n`)
    .replace(/<\/blockquote>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<br\s*\/?>/gi, '\n')
    // Block closes become a blank line, not a single newline: paragraph
    // boundaries are what the sentence and paragraph statistics count, and what
    // the drafter's HTML rebuild reads back.
    .replace(new RegExp(`</(${BLOCK_TAGS.join('|')})>`, 'gi'), '\n\n');

  const text = sanitizeHtml(structured, {
    allowedTags: [],
    allowedAttributes: {},
    // Drop the content of these entirely rather than inlining CSS or scripts.
    nonTextTags: ['style', 'script', 'textarea', 'option', 'noscript'],
  });
  return decodeEntities(text);
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  rsquo: '’',
  lsquo: '‘',
  ldquo: '“',
  rdquo: '”',
  pound: '£',
  euro: '€',
};

function decodeEntities(input: string): string {
  return input
    .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&([a-z]+);/gi, (m, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? m);
}

/* --- Step 2: line normalisation ------------------------------------------ */

export function normaliseLines(input: string): string {
  return input
    .replace(/\r\n?/g, '\n')
    // Alternation rather than a character class: \u200d is a joiner, and a
    // class containing it is flagged as potentially matching half a grapheme.
    .replace(/\u200b|\u200c|\u200d|\ufeff/g, '')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
}

/* --- Step 3: quote stripping --------------------------------------------- */

const ANGLE_QUOTE = /^\s*>{1,}\s/;
const ANGLE_QUOTE_MIN_RUN = 3;

/** Counts angle-quoted lines from `start`, skipping blank lines between them. */
function angleQuotedRunFrom(lines: readonly string[], start: number): number {
  let run = 0;
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (line.trim() === '') continue;
    if (!ANGLE_QUOTE.test(line)) break;
    run += 1;
    if (run >= ANGLE_QUOTE_MIN_RUN) break;
  }
  return run;
}

const QUOTE_PATTERNS: readonly RegExp[] = [
  /^-{2,}\s*Original Message\s*-{2,}/im,
  /^On .{5,120}\b(wrote|said):\s*$/m,
];

export interface QuoteSplit {
  readonly kept: string;
  readonly quoted: string;
  readonly depth: number;
}

/**
 * Cuts the body at the earliest quote marker, scanning from the start and
 * requiring every match to be at line start. The removed text is retained for
 * thread reconstruction; only the kept portion becomes body_text.
 */
export function stripQuotes(input: string): QuoteSplit {
  const lines = input.split('\n');
  const candidates: number[] = [];

  for (const pattern of QUOTE_PATTERNS) {
    const m = pattern.exec(input);
    if (m) candidates.push(input.slice(0, m.index).split('\n').length - 1);
  }

  const sentinel = lines.findIndex((l) => l.includes(QUOTE_SENTINEL));
  if (sentinel >= 0) candidates.push(sentinel);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    // A row of underscores followed within 3 lines by a From: header.
    if (/^_{10,}$/.test(line.trim())) {
      const window = lines.slice(i + 1, i + 4).join('\n');
      if (/^From:\s*.+$/m.test(window)) candidates.push(i);
    }
    // A From: header followed within 4 lines by both a Sent:/Date: and a To:.
    if (/^From:\s*.+$/.test(line)) {
      const window = lines.slice(i + 1, i + 5).join('\n');
      if (/^(Sent|Date):\s*.+$/m.test(window) && /^To:\s*.+$/m.test(window)) candidates.push(i);
    }
    // Three or more consecutive angle-quoted lines. Blank lines between them do
    // not break the run: HTML mail puts each quoted line in its own paragraph,
    // so requiring literal adjacency would miss every quoted block from Outlook.
    if (ANGLE_QUOTE.test(line) && angleQuotedRunFrom(lines, i) >= ANGLE_QUOTE_MIN_RUN) {
      candidates.push(i);
    }
  }

  if (candidates.length === 0) return { kept: input, quoted: '', depth: 0 };

  const cutAt = Math.min(...candidates);
  const kept = lines.slice(0, cutAt).join('\n');
  const quoted = lines.slice(cutAt).join('\n');
  const depth = Math.max(
    ...quoted.split('\n').map((l) => l.match(/^\s*(>+)/)?.[1]?.length ?? 0),
    1,
  );
  return { kept, quoted, depth };
}

/* --- Step 4: signature stripping ----------------------------------------- */

const SIG_MIN_LINES = 2;
const SIG_MAX_LINES = 15;
const SIG_MIN_SAMPLES = 3;

export interface SignatureSplit {
  readonly kept: string;
  readonly detected: boolean;
}

export function stripSignature(
  input: string,
  senderPriorBodies: readonly string[] = [],
): SignatureSplit {
  // Pass one: the RFC 3676 delimiter.
  const lines = input.split('\n');
  const delimiter = lines.findIndex((l) => /^--\s*$/.test(l));
  if (delimiter >= 0) {
    return { kept: lines.slice(0, delimiter).join('\n'), detected: true };
  }

  // Pass two: the longest common trailing block across three or more prior
  // bodies from the same sender.
  if (senderPriorBodies.length >= SIG_MIN_SAMPLES) {
    const suffix = longestCommonLineSuffix([input, ...senderPriorBodies]);
    if (suffix.length >= SIG_MIN_LINES && suffix.length <= SIG_MAX_LINES) {
      return { kept: lines.slice(0, lines.length - suffix.length).join('\n'), detected: true };
    }
  }
  return { kept: input, detected: false };
}

function longestCommonLineSuffix(bodies: readonly string[]): string[] {
  const lineSets = bodies.map((b) => b.split('\n').map((l) => l.trim()));
  const first = lineSets[0];
  if (!first) return [];
  const shortest = Math.min(...lineSets.map((l) => l.length));
  const suffix: string[] = [];
  for (let back = 1; back <= shortest; back += 1) {
    const candidate = first[first.length - back];
    if (candidate === undefined || candidate === '') break;
    if (!lineSets.every((ls) => ls[ls.length - back] === candidate)) break;
    suffix.unshift(candidate);
  }
  return suffix;
}

/* --- Step 5: boilerplate stripping --------------------------------------- */

/** Only strips from the tail, never from the middle. */
export function stripBoilerplate(input: string): string {
  const lines = input.split('\n');
  let cut = lines.length;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = (lines[i] ?? '').toLowerCase().trim();
    if (line === '') continue;
    if (DISCLAIMERS.some((d) => line.includes(d))) {
      cut = i;
      continue;
    }
    break;
  }
  return lines.slice(0, cut).join('\n');
}

/* --- Step 6: whitespace finalisation ------------------------------------- */

export function finaliseWhitespace(input: string): string {
  return input
    .split('\n')
    .map((line) => (line.startsWith('- ') ? line : line.replace(/ {2,}/g, ' ')))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/* --- Step 7: language detection ------------------------------------------ */

const LANGUAGE_MARKERS: Readonly<Record<string, readonly string[]>> = {
  en: ['the', 'and', 'you', 'for', 'that', 'with', 'this', 'have', 'please', 'we'],
  fr: ['le', 'la', 'les', 'vous', 'nous', 'pour', 'avec', 'bonjour', 'merci', 'est'],
  de: ['der', 'die', 'das', 'und', 'sie', 'mit', 'nicht', 'ist', 'ich', 'wir'],
  es: ['el', 'la', 'los', 'que', 'para', 'con', 'gracias', 'hola', 'es', 'una'],
  nl: ['het', 'een', 'niet', 'met', 'voor', 'wij', 'bedankt', 'ik', 'zijn', 'aan'],
  it: ['il', 'che', 'per', 'con', 'grazie', 'sono', 'una', 'non', 'del', 'della'],
};

/**
 * A deliberately small heuristic detector: the system assumes English and must
 * detect and skip non-English mail rather than mishandle it (manifest 0.4).
 * Returns an ISO 639-1 code, or null when the text is too short to judge.
 */
export function detectLanguage(text: string): string | null {
  if (text.length < MIN_LANGUAGE_DETECT_CHARS) return null;
  const words = (text.toLowerCase().match(/[\p{L}']+/gu) ?? []) as string[];
  if (words.length < 8) return null;

  const ranked = Object.entries(LANGUAGE_MARKERS)
    .map(([lang, list]) => [lang, words.filter((w) => list.includes(w)).length] as const)
    .sort((a, b) => b[1] - a[1]);

  const top = ranked[0];
  const second = ranked[1];
  if (!top || top[1] === 0) return null;
  // Require a clear lead; English shares short words with several neighbours,
  // and a tie is far more likely to be English than a false positive.
  if (second && top[1] - second[1] < 2) return 'en';
  return top[0];
}

/* --- Step 8: truncation --------------------------------------------------- */

/** Head-and-tail retention: action requests cluster at both ends. */
export function truncate(input: string): string {
  if (input.length <= BODY_MAX_CHARS) return input;
  const head = cutOnSentenceBoundary(input, BODY_HEAD_CHARS, 'before');
  const tail = cutOnSentenceBoundary(input, input.length - BODY_TAIL_CHARS, 'after');
  return `${input.slice(0, head)}${TRUNCATION_MARKER}${input.slice(tail)}`;
}

function cutOnSentenceBoundary(
  input: string,
  target: number,
  direction: 'before' | 'after',
): number {
  const from = Math.max(0, target - SENTENCE_SEARCH_WINDOW);
  const to = Math.min(input.length, target + SENTENCE_SEARCH_WINDOW);
  const window = input.slice(from, to);
  const boundaries: number[] = [];
  const re = /[.!?]\s/g;
  let m: RegExpExecArray | null = re.exec(window);
  while (m !== null) {
    boundaries.push(from + m.index + 1);
    m = re.exec(window);
  }
  if (boundaries.length === 0) return target;
  const pick =
    direction === 'before'
      ? boundaries.filter((b) => b <= target).pop()
      : boundaries.find((b) => b >= target);
  return pick ?? target;
}

/* --- The pipeline --------------------------------------------------------- */

export function normalise(
  rawBody: string,
  contentType: 'text' | 'html',
  ctx: NormaliseContext = {},
): NormalisedBody {
  const original = rawBody ?? '';
  const step1 = contentType === 'html' ? htmlToText(original) : original;
  const step2 = normaliseLines(step1);
  const quote = stripQuotes(step2);
  const signature = stripSignature(quote.kept, ctx.senderPriorBodies ?? []);
  const step5 = stripBoilerplate(signature.kept);
  const step6 = finaliseWhitespace(step5);
  const language = detectLanguage(step6);
  const text = truncate(step6);

  return {
    text,
    quotedText: quote.quoted.split(QUOTE_SENTINEL).join('').trim(),
    hash: sha256Hex(text),
    tokens: Math.ceil(text.length / CHARS_PER_TOKEN),
    language,
    hasQuote: quote.quoted.length > 0,
    quoteDepth: quote.quoted.length > 0 ? quote.depth : 0,
    signatureDetected: signature.detected,
    strippedChars: Math.max(0, original.length - text.length),
  };
}
