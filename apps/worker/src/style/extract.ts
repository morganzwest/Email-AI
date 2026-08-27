/**
 * Manifest section 10.1 and 10.3. Deterministic feature extraction.
 *
 * These are measured, not asked for: models mis-report their own statistics,
 * and these numbers become hard constraints in the drafting prompt.
 */
import {
  STYLE_CLASS_MIN_SAMPLES,
  STYLE_MAX_QUOTE_RATIO,
  STYLE_MIN_FORWARD_WORDS,
  STYLE_MIN_WORDS,
  type GreetingPattern,
  type OpeningMove,
  type Quantitative,
  type QuantitativeBlock,
  type RecipientClass,
  type SignoffPattern,
} from '@mailtriage/contracts';
import {
  ACKNOWLEDGEMENTS,
  APOLOGIES,
  CONTRACTIONS,
  DIRECTIVES,
  GRATITUDE,
  HEDGES,
  PLEASANTRIES,
} from './lexicons.ts';

export interface SentMessage {
  readonly id: string;
  readonly body: string;
  readonly recipientClass: RecipientClass;
  readonly subject: string | null;
  readonly sentAt: Date;
  /** Receipt time of the message being replied to, when the thread is known. */
  readonly parentReceivedAt: Date | null;
  /** Proportion of the raw body that was quoted history. */
  readonly quoteRatio: number;
  readonly isForward: boolean;
}

const PER_100_WORDS = 100;

/* --- Greetings and sign-offs --------------------------------------------- */

const GREETING_RULES: ReadonlyArray<readonly [GreetingPattern, RegExp]> = [
  ['hi_first', /^hi\b[\s,]/i],
  ['hello_first', /^hello\b[\s,]/i],
  ['dear_title_last', /^dear\s+(mr|mrs|ms|miss|dr|prof)\b/i],
  ['dear_first', /^dear\b[\s,]/i],
  ['morning', /^(good\s+(morning|afternoon|evening)|morning)\b/i],
  ['name_only', /^[A-Z][a-z]+([\s-][A-Z][a-z]+)?\s*,\s*$/],
];

export function classifyGreeting(body: string): GreetingPattern {
  const first = body.split('\n').find((l) => l.trim() !== '')?.trim() ?? '';
  if (first === '') return 'none';
  for (const [pattern, re] of GREETING_RULES) {
    if (re.test(first)) return pattern;
  }
  return 'none';
}

const SIGNOFF_RULES: ReadonlyArray<readonly [SignoffPattern, RegExp]> = [
  ['many_thanks', /^many\s+thanks\b/i],
  ['thanks_again', /^thanks\s+again\b/i],
  ['kind_regards', /^kind(est)?\s+regards\b/i],
  ['best_regards', /^best\s+regards\b/i],
  ['speak_soon', /^speak\s+soon\b/i],
  ['regards', /^regards\b/i],
  ['thanks', /^(thanks|thank\s+you|cheers\s+thanks)\b/i],
  ['best', /^best\b/i],
  ['cheers', /^cheers\b/i],
];

export function classifySignoff(body: string): SignoffPattern {
  const lines = body
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');
  const tail = lines.slice(-3);
  for (const line of tail) {
    for (const [pattern, re] of SIGNOFF_RULES) {
      if (re.test(line)) return pattern;
    }
  }
  return 'none';
}

/* --- Opening move --------------------------------------------------------- */

export function classifyOpeningMove(body: string): OpeningMove {
  const lines = body
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '');
  // Skip the greeting line if there is one.
  const start = classifyGreeting(body) === 'none' ? 0 : 1;
  const rest = lines.slice(start).join(' ');
  const firstSentence = splitSentences(rest)[0]?.toLowerCase() ?? '';
  if (firstSentence === '') return 'substance';
  if (PLEASANTRIES.some((p) => firstSentence.includes(p))) return 'pleasantry';
  if (ACKNOWLEDGEMENTS.some((a) => firstSentence.includes(a))) return 'acknowledgement';
  if (firstSentence.includes('?')) return 'question';
  return 'substance';
}

/* --- Counting primitives -------------------------------------------------- */

export function words(text: string): string[] {
  return text.match(/[\p{L}\p{N}'’-]+/gu) ?? [];
}

export function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+(?=[A-Z"'(])/)
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

function countLexicon(text: string, lexicon: readonly string[]): number {
  const lower = text.toLowerCase();
  let n = 0;
  for (const entry of lexicon) {
    let from = 0;
    for (;;) {
      const at = lower.indexOf(entry, from);
      if (at === -1) break;
      n += 1;
      from = at + entry.length;
    }
  }
  return n;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx] ?? 0;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? null;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function distribution<K extends string>(values: readonly K[], keys: readonly K[]): Record<K, number> {
  const out = Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
  for (const v of values) out[v] += 1;
  if (values.length === 0) return out;
  for (const k of keys) out[k] = Number((out[k] / values.length).toFixed(4));
  return out;
}

const GREETING_KEYS: readonly GreetingPattern[] = [
  'hi_first',
  'hello_first',
  'dear_first',
  'dear_title_last',
  'name_only',
  'morning',
  'none',
];
const SIGNOFF_KEYS: readonly SignoffPattern[] = [
  'thanks',
  'many_thanks',
  'thanks_again',
  'kind_regards',
  'best_regards',
  'regards',
  'best',
  'cheers',
  'speak_soon',
  'none',
];
const OPENING_KEYS: readonly OpeningMove[] = ['pleasantry', 'acknowledgement', 'substance', 'question'];

/* --- The block ------------------------------------------------------------ */

export function extractBlock(corpus: readonly SentMessage[]): QuantitativeBlock {
  const wordCounts: number[] = [];
  const sentenceLengths: number[] = [];
  const paragraphCounts: number[] = [];
  const greetings: GreetingPattern[] = [];
  const signoffs: SignoffPattern[] = [];
  const openings: OpeningMove[] = [];
  const replyLatencies: number[] = [];

  let totalWords = 0;
  let contractions = 0;
  let hedges = 0;
  let directives = 0;
  let gratitude = 0;
  let apologies = 0;
  let exclamations = 0;
  let questions = 0;
  let bulletMessages = 0;
  let singular = 0;
  let plural = 0;

  for (const m of corpus) {
    const w = words(m.body);
    wordCounts.push(w.length);
    totalWords += w.length;

    const sentences = splitSentences(m.body);
    for (const s of sentences) sentenceLengths.push(words(s).length);

    paragraphCounts.push(m.body.split(/\n\s*\n/).filter((p) => p.trim() !== '').length);

    greetings.push(classifyGreeting(m.body));
    signoffs.push(classifySignoff(m.body));
    openings.push(classifyOpeningMove(m.body));

    contractions += countLexicon(m.body, CONTRACTIONS);
    hedges += countLexicon(m.body, HEDGES);
    directives += countLexicon(m.body, DIRECTIVES);
    gratitude += countLexicon(m.body, GRATITUDE);
    apologies += countLexicon(m.body, APOLOGIES);

    exclamations += (m.body.match(/!/g) ?? []).length;
    questions += (m.body.match(/\?/g) ?? []).length;

    const listLines = m.body.split('\n').filter((l) => /^\s*([-*•]|\d+[.)])\s/.test(l)).length;
    if (listLines >= 2) bulletMessages += 1;

    const lower = m.body.toLowerCase();
    singular += (lower.match(/\b(i|me|my|mine)\b/g) ?? []).length;
    plural += (lower.match(/\b(we|us|our|ours)\b/g) ?? []).length;

    if (m.parentReceivedAt) {
      replyLatencies.push((m.sentAt.getTime() - m.parentReceivedAt.getTime()) / 60_000);
    }
  }

  const n = corpus.length;
  const sortedWords = [...wordCounts].sort((a, b) => a - b);
  const per100 = (count: number) =>
    totalWords === 0 ? 0 : Number(((count / totalWords) * PER_100_WORDS).toFixed(3));

  return {
    n,
    greeting_distribution: distribution(greetings, GREETING_KEYS),
    signoff_distribution: distribution(signoffs, SIGNOFF_KEYS),
    mean_words: n === 0 ? 0 : Number((totalWords / n).toFixed(2)),
    p50_words: percentile(sortedWords, 0.5),
    p90_words: percentile(sortedWords, 0.9),
    mean_sentence_words:
      sentenceLengths.length === 0
        ? 0
        : Number((sentenceLengths.reduce((a, b) => a + b, 0) / sentenceLengths.length).toFixed(2)),
    paragraphs_mean:
      n === 0 ? 0 : Number((paragraphCounts.reduce((a, b) => a + b, 0) / n).toFixed(2)),
    contraction_rate: per100(contractions),
    exclamation_rate: n === 0 ? 0 : Number((exclamations / n).toFixed(3)),
    question_rate: n === 0 ? 0 : Number((questions / n).toFixed(3)),
    hedge_rate: per100(hedges),
    directive_rate: per100(directives),
    gratitude_rate: per100(gratitude),
    apology_rate: per100(apologies),
    bullet_message_rate: n === 0 ? 0 : Number((bulletMessages / n).toFixed(3)),
    opening_move: distribution(openings, OPENING_KEYS),
    median_reply_minutes: (() => {
      const m = median(replyLatencies);
      return m === null ? null : Math.round(m);
    })(),
    first_person: plural === 0 ? singular : Number((singular / plural).toFixed(2)),
  };
}

export function extractQuantitative(corpus: readonly SentMessage[]): Quantitative {
  const byClass: Partial<Record<RecipientClass, QuantitativeBlock>> = {};
  const classes = new Set(corpus.map((m) => m.recipientClass));
  for (const cls of classes) {
    const slice = corpus.filter((m) => m.recipientClass === cls);
    // Do not report a class the model would then be tempted to generalise from.
    if (slice.length < STYLE_CLASS_MIN_SAMPLES) continue;
    byClass[cls] = extractBlock(slice);
  }
  return { overall: extractBlock(corpus), by_recipient_class: byClass };
}

/**
 * Manifest 10.3. Corpus selection is part of the measurement: a corpus full of
 * one-word replies and untouched forwards describes nobody's voice.
 */
export function selectCorpus(candidates: readonly SentMessage[]): SentMessage[] {
  return candidates.filter((m) => {
    const wordCount = words(m.body).length;
    if (m.quoteRatio >= STYLE_MAX_QUOTE_RATIO) return false;
    if (m.isForward) return wordCount >= STYLE_MIN_FORWARD_WORDS;
    return wordCount >= STYLE_MIN_WORDS;
  });
}

/**
 * Samples evenly across the window so a busy fortnight does not dominate
 * (manifest 10.3).
 */
export function sampleEvenly<T>(items: readonly T[], cap: number): T[] {
  if (items.length <= cap) return [...items];
  const step = items.length / cap;
  const out: T[] = [];
  for (let i = 0; i < cap; i += 1) {
    const item = items[Math.floor(i * step)];
    if (item !== undefined) out.push(item);
  }
  return out;
}
