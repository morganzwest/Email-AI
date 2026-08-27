/**
 * The signed-in user's mailbox. Every screen is scoped to it, and RLS makes the
 * scoping load-bearing rather than advisory.
 */
import 'server-only';
import { cache } from 'react';
import type {
  AutomationMode,
  BackfillState,
  FilingMode,
  RoleArchetype,
} from '@mailtriage/contracts';
import { withUser } from './db.ts';

export interface MailboxSummary {
  id: string;
  upn: string;
  display_name: string | null;
  timezone: string;
  role_archetype: RoleArchetype;
  industry: string | null;
  automation_mode: AutomationMode;
  filing_mode: FilingMode;
  drafting_enabled: boolean;
  body_retention_days: number;
  connection_status: 'connected' | 'disconnected' | 'suspended';
  backfill_state: BackfillState;
  shadow_until: Date | null;
  signature_html: string | null;
}

/** Cached per request so a page with six components issues one query, not six. */
export const requireMailbox = cache(async (): Promise<MailboxSummary> => {
  const mailbox = await withUser(async (tx) => {
    const [row] = await tx<MailboxSummary[]>`
      select id, upn, display_name, timezone, role_archetype, industry,
             automation_mode, filing_mode, drafting_enabled, body_retention_days,
             connection_status, backfill_state, shadow_until, signature_html
        from mailbox order by created_at limit 1`;
    return row ?? null;
  });
  if (!mailbox) {
    throw new Error('No mailbox is connected for this account');
  }
  return mailbox;
});

export const findMailbox = cache(async (): Promise<MailboxSummary | null> => {
  return withUser(async (tx) => {
    const [row] = await tx<MailboxSummary[]>`
      select id, upn, display_name, timezone, role_archetype, industry,
             automation_mode, filing_mode, drafting_enabled, body_retention_days,
             connection_status, backfill_state, shadow_until, signature_html
        from mailbox order by created_at limit 1`;
    return row ?? null;
  });
});
