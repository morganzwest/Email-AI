/** style_profile reads and writes, including the override merge. */
import {
  StyleCardSchema,
  StyleOverridesSchema,
  type Quantitative,
  type RecipientClass,
  type StyleCard,
  type StyleClassEntry,
  type StyleOverrides,
} from '@mailtriage/contracts';
import type { Db } from '../index.ts';

export interface StyleProfileRow {
  id: string;
  version: number;
  corpus_size: number;
  quantitative: unknown;
  style_card: unknown;
  user_overrides: unknown;
}

export interface ActiveStyle {
  readonly version: number;
  readonly corpusSize: number;
  readonly card: StyleCard;
  readonly overrides: StyleOverrides;
  /** The card with overrides merged in, which is what the drafter sees. */
  readonly effective: StyleCard;
}

/**
 * Manifest 10.4. Overrides are a partial style card, deep-merged over the
 * generated one with overrides winning at leaf level. They survive rebuilds.
 */
export function mergeOverrides(card: StyleCard, overrides: StyleOverrides): StyleCard {
  const perClass: Partial<Record<RecipientClass, StyleClassEntry>> = {
    ...card.per_recipient_class,
  };
  for (const [cls, entry] of Object.entries(overrides.per_recipient_class ?? {})) {
    if (!entry) continue;
    const key = cls as RecipientClass;
    const base = perClass[key];
    if (base) {
      perClass[key] = { ...base, ...entry };
    } else if (entry.greeting !== undefined && entry.signoff !== undefined && entry.target_words !== undefined) {
      perClass[key] = {
        greeting: entry.greeting,
        signoff: entry.signoff,
        target_words: entry.target_words,
        ...(entry.sentence_range === undefined ? {} : { sentence_range: entry.sentence_range }),
        ...(entry.lists_allowed === undefined ? {} : { lists_allowed: entry.lists_allowed }),
      };
    }
  }
  return {
    voice_summary: overrides.voice_summary ?? card.voice_summary,
    characteristic_phrases: overrides.characteristic_phrases ?? card.characteristic_phrases,
    avoided_patterns: overrides.avoided_patterns ?? card.avoided_patterns,
    formatting: { ...card.formatting, ...(overrides.formatting ?? {}) },
    per_recipient_class: perClass,
  };
}

export async function getActiveStyle(db: Db, mailboxId: string): Promise<ActiveStyle | null> {
  const [row] = await db<StyleProfileRow[]>`
    select id, version, corpus_size, quantitative, style_card, user_overrides
      from style_profile where mailbox_id = ${mailboxId}::uuid and is_active`;
  if (!row) return null;

  const card = StyleCardSchema.safeParse(row.style_card);
  const overrides = StyleOverridesSchema.safeParse(row.user_overrides ?? {});
  if (!card.success) return null;

  const parsedOverrides = overrides.success ? overrides.data : {};
  return {
    version: row.version,
    corpusSize: row.corpus_size,
    card: card.data,
    overrides: parsedOverrides,
    effective: mergeOverrides(card.data, parsedOverrides),
  };
}

export interface SaveStyleInput {
  readonly mailboxId: string;
  readonly quantitative: Quantitative;
  readonly card: StyleCard;
  readonly corpusSize: number;
  readonly corpusFrom: string;
  readonly corpusTo: string;
  readonly model: string | null;
  readonly promptVersion: string;
}

/** A rebuild replaces style_card and quantitative only; overrides carry forward. */
export async function saveStyleProfile(db: Db, input: SaveStyleInput): Promise<number> {
  const [prev] = await db<{ version: number; user_overrides: unknown }[]>`
    select version, user_overrides from style_profile
     where mailbox_id = ${input.mailboxId}::uuid order by version desc limit 1`;
  const version = (prev?.version ?? 0) + 1;

  // Overrides survive a rebuild; anything that no longer parses is dropped
  // rather than carried forward as an unvalidated blob.
  const carried = StyleOverridesSchema.safeParse(prev?.user_overrides ?? {});
  const overrides: StyleOverrides = carried.success ? carried.data : {};

  await db`update style_profile set is_active = false
            where mailbox_id = ${input.mailboxId}::uuid and is_active`;
  await db`
    insert into style_profile
      (mailbox_id, version, corpus_size, corpus_from, corpus_to, quantitative,
       style_card, user_overrides, model, prompt_version, is_active)
    values (${input.mailboxId}::uuid, ${version}, ${input.corpusSize},
            ${input.corpusFrom}::date, ${input.corpusTo}::date,
            ${db.json(input.quantitative)}, ${db.json(input.card)},
            ${db.json(overrides)},
            ${input.model}, ${input.promptVersion}, true)`;
  return version;
}
