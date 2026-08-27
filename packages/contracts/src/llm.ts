/**
 * Manifest section 9. Schemas for every model output, the LlmClient surface,
 * and the style card shape. LLM output is an external boundary: parse, never cast.
 */
import { z } from 'zod';
import { ActionType, DraftFlag, RecipientClass, Urgency } from './domain.ts';

/* --- Router, manifest 9.1 ------------------------------------------------ */

export const RoutingOutputSchema = z.object({
  folder_path: z.string().min(1),
  folder_confidence: z.number().min(0).max(1),
  categories: z.array(z.string()).max(3),
  category_confidence: z.number().min(0).max(1),
  requires_action: z.boolean(),
  action_type: ActionType.optional(),
  action_summary: z.string().max(140).optional(),
  response_required: z.boolean(),
  urgency: Urgency,
  deadline_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  reasoning: z.string().max(200),
});
export type RoutingOutput = z.infer<typeof RoutingOutputSchema>;

/* --- Folder profiler, manifest 9.2 --------------------------------------- */

export const FolderProfileSchema = z.object({
  purpose: z.string().min(1),
  inclusion_signals: z.array(z.string()).default([]),
  exclusion_signals: z.array(z.string()).default([]),
  typical_senders: z.array(z.string()).default([]),
  sender_domains: z.array(z.string()).default([]),
  expected_weekly_volume: z.number().int().min(0).default(0),
  confidence: z.number().min(0).max(1),
  is_routing_target: z.boolean(),
});
export type FolderProfile = z.infer<typeof FolderProfileSchema>;

/* --- Style card, manifest 9.3 and architecture 9.3 ----------------------- */

export const StyleClassEntrySchema = z.object({
  greeting: z.string(),
  signoff: z.string(),
  target_words: z.number().int().min(5).max(1000),
  sentence_range: z.string().optional(),
  lists_allowed: z.boolean().optional(),
});
export type StyleClassEntry = z.infer<typeof StyleClassEntrySchema>;

export const StyleCardSchema = z.object({
  voice_summary: z.string(),
  characteristic_phrases: z.array(z.string()).default([]),
  avoided_patterns: z.array(z.string()).default([]),
  formatting: z
    .object({ paragraphs: z.string().optional(), lists: z.string().optional() })
    .default({}),
  per_recipient_class: z.record(RecipientClass, StyleClassEntrySchema).default({}),
});
export type StyleCard = z.infer<typeof StyleCardSchema>;

/** A partial style card written by the Voice screen; leaves win at merge time. */
export const StyleOverridesSchema = z.object({
  voice_summary: z.string().optional(),
  characteristic_phrases: z.array(z.string()).optional(),
  avoided_patterns: z.array(z.string()).optional(),
  formatting: z
    .object({ paragraphs: z.string().optional(), lists: z.string().optional() })
    .optional(),
  per_recipient_class: z.record(RecipientClass, StyleClassEntrySchema.partial()).optional(),
});
export type StyleOverrides = z.infer<typeof StyleOverridesSchema>;

/* --- Drafter, manifest 9.4 ----------------------------------------------- */

export const DraftGapSchema = z.object({ marker: z.string(), description: z.string() });
export type DraftGap = z.infer<typeof DraftGapSchema>;

export const DraftOutputSchema = z.object({
  body: z.string().min(1),
  gaps: z.array(DraftGapSchema).default([]),
  confidence: z.number().min(0).max(1),
  flags: z.array(DraftFlag).default([]),
});
export type DraftOutput = z.infer<typeof DraftOutputSchema>;

/* --- Client surface, manifest 9.5 ---------------------------------------- */

export type LlmPurpose = 'route' | 'profile' | 'style' | 'draft';

export interface SystemBlock {
  readonly text: string;
  /** Marks the block with cache_control: ephemeral. Cached blocks come first. */
  readonly cache: boolean;
}

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  // The JSON Schema handed to the Anthropic API verbatim; its shape is the
  // provider's, not ours, so it stays an opaque record rather than a Zod type.
  readonly input_schema: Record<string, unknown>;
}

export interface Usage {
  readonly inputTokens: number;
  readonly cachedReadTokens: number;
  readonly cachedWriteTokens: number;
  readonly outputTokens: number;
  readonly durationMs: number;
}

export interface LlmRequest<T> {
  readonly purpose: LlmPurpose;
  readonly model: string;
  readonly promptVersion: string;
  readonly system: SystemBlock[];
  readonly user: string;
  readonly tool: ToolDefinition;
  readonly schema: z.ZodType<T, z.ZodTypeDef, unknown>;
  readonly maxTokens: number;
  readonly temperature: number;
  readonly mailboxId: string;
  readonly correlationId: string;
}

export interface LlmClient {
  call<T>(req: LlmRequest<T>): Promise<{ value: T; usage: Usage }>;
}

/** A versioned prompt module. Every file in llm/prompts exports this shape. */
export interface PromptModule<TInput, TOutput> {
  readonly version: string;
  readonly system: (input: TInput) => SystemBlock[];
  readonly buildUser: (input: TInput) => string;
  readonly tool: ToolDefinition;
  readonly schema: z.ZodType<TOutput, z.ZodTypeDef, unknown>;
  readonly maxTokens: number;
  readonly temperature: number;
}
