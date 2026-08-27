/**
 * Manifest section 9.1, system block 2. The taxonomy digest is regenerated only
 * when profile_version changes, so it is cache-stable across every message in a
 * given week. Capped at 4,000 tokens.
 */
import {
  CHARS_PER_TOKEN,
  MAX_ROUTING_TARGETS,
  TAXONOMY_DIGEST_MAX_TOKENS,
} from '@mailtriage/contracts';
import type { Db } from '../db/index.ts';

interface DigestFolderRow {
  path: string;
  purpose: string | null;
  inclusion_signals: unknown;
  exclusion_signals: unknown;
  expected_weekly_volume: number | null;
}

interface DigestCategoryRow {
  display_name: string;
  purpose: string | null;
}

interface DigestMailboxRow {
  role_archetype: string;
  industry: string | null;
  timezone: string;
}

const MAX_DIGEST_CHARS = Math.floor(TAXONOMY_DIGEST_MAX_TOKENS * CHARS_PER_TOKEN);

function joinSignals(value: unknown): string {
  if (!Array.isArray(value)) return '';
  return value.filter((v): v is string => typeof v === 'string').join('; ');
}

export async function buildTaxonomyDigest(db: Db, mailboxId: string): Promise<string> {
  const [mailbox] = await db<DigestMailboxRow[]>`
    select role_archetype, industry, timezone from mailbox where id = ${mailboxId}::uuid`;

  const folders = await db<DigestFolderRow[]>`
    select path, purpose, inclusion_signals, exclusion_signals, expected_weekly_volume
      from mail_folder
     where mailbox_id = ${mailboxId}::uuid and is_routing_target and not is_frozen
     order by coalesce(expected_weekly_volume, 0) desc, path
     limit ${MAX_ROUTING_TARGETS}`;

  const categories = await db<DigestCategoryRow[]>`
    select display_name, purpose from outlook_category
     where mailbox_id = ${mailboxId}::uuid and is_assignable
     order by display_name`;

  const header = `MAILBOX TAXONOMY (owner role: ${mailbox?.role_archetype ?? 'unknown'}, industry: ${
    mailbox?.industry ?? 'not stated'
  }, timezone: ${mailbox?.timezone ?? 'Europe/London'})`;

  const folderLines: string[] = ['', 'FOLDERS'];
  for (const f of folders) {
    const block = [`${f.path} | ${f.purpose ?? 'purpose not yet derived'}`];
    const include = joinSignals(f.inclusion_signals);
    const exclude = joinSignals(f.exclusion_signals);
    if (include) block.push(`  include: ${include}`);
    if (exclude) block.push(`  exclude: ${exclude}`);
    if (f.expected_weekly_volume !== null) block.push(`  typical volume: ${f.expected_weekly_volume}/week`);
    const candidate = [...folderLines, ...block].join('\n');
    // Stop adding folders once the cap is in sight rather than truncating
    // mid-block, which would leave a half-described folder in the prompt.
    if (candidate.length > MAX_DIGEST_CHARS - 400) break;
    folderLines.push(...block);
  }

  const categoryLines = ['', 'CATEGORIES'];
  for (const c of categories) {
    categoryLines.push(`${c.display_name} | ${c.purpose ?? 'purpose not yet derived'}`);
  }

  const digest = [header, ...folderLines, ...categoryLines].join('\n');
  return digest.length > MAX_DIGEST_CHARS ? digest.slice(0, MAX_DIGEST_CHARS) : digest;
}
