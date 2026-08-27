/** Manifest section 10.1. The measured, deterministic half of the style profile. */
import { z } from 'zod';
import { RecipientClass } from './domain.ts';

export const GreetingPattern = z.enum([
  'hi_first',
  'hello_first',
  'dear_first',
  'dear_title_last',
  'name_only',
  'morning',
  'none',
]);
export type GreetingPattern = z.infer<typeof GreetingPattern>;

export const SignoffPattern = z.enum([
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
]);
export type SignoffPattern = z.infer<typeof SignoffPattern>;

export const OpeningMove = z.enum(['pleasantry', 'acknowledgement', 'substance', 'question']);
export type OpeningMove = z.infer<typeof OpeningMove>;

export const QuantitativeBlockSchema = z.object({
  n: z.number().int().min(0),
  greeting_distribution: z.record(GreetingPattern, z.number()),
  signoff_distribution: z.record(SignoffPattern, z.number()),
  mean_words: z.number(),
  p50_words: z.number(),
  p90_words: z.number(),
  mean_sentence_words: z.number(),
  paragraphs_mean: z.number(),
  contraction_rate: z.number(),
  exclamation_rate: z.number(),
  question_rate: z.number(),
  hedge_rate: z.number(),
  directive_rate: z.number(),
  gratitude_rate: z.number(),
  apology_rate: z.number(),
  bullet_message_rate: z.number(),
  opening_move: z.record(OpeningMove, z.number()),
  median_reply_minutes: z.number().nullable(),
  first_person: z.number(),
});
export type QuantitativeBlock = z.infer<typeof QuantitativeBlockSchema>;

export const QuantitativeSchema = z.object({
  overall: QuantitativeBlockSchema,
  by_recipient_class: z.record(RecipientClass, QuantitativeBlockSchema),
});
export type Quantitative = z.infer<typeof QuantitativeSchema>;
