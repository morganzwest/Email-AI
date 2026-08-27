/** Typed mailbox queries. The worker bypasses RLS, so every query scopes explicitly. */
import type { AutomationMode, BackfillState, FilingMode, RoleArchetype } from '@mailtriage/contracts';
import { sql, type Db } from '../index.ts';

export interface MailboxRow {
  id: string;
  user_id: string;
  ms_user_id: string;
  upn: string;
  tenant_id: string;
  display_name: string | null;
  timezone: string;
  locale: string;
  role_archetype: RoleArchetype;
  industry: string | null;
  signature_html: string | null;
  signature_text: string | null;
  automation_mode: AutomationMode;
  filing_mode: FilingMode;
  drafting_enabled: boolean;
  body_retention_days: number;
  immutable_ids_enabled: boolean;
  connection_status: 'connected' | 'disconnected' | 'suspended';
  backfill_state: BackfillState;
  shadow_until: Date | null;
}

const COLUMNS = sql`
  id, user_id, ms_user_id, upn, tenant_id, display_name, timezone, locale,
  role_archetype, industry, signature_html, signature_text, automation_mode,
  filing_mode, drafting_enabled, body_retention_days, immutable_ids_enabled,
  connection_status, backfill_state, shadow_until`;

export async function getMailbox(db: Db, mailboxId: string): Promise<MailboxRow | null> {
  const [row] = await db<MailboxRow[]>`select ${COLUMNS} from mailbox where id = ${mailboxId}::uuid`;
  return row ?? null;
}

export async function listConnectedMailboxes(db: Db): Promise<MailboxRow[]> {
  return db<MailboxRow[]>`
    select ${COLUMNS} from mailbox where connection_status = 'connected' order by created_at`;
}

export async function setBackfillState(
  db: Db,
  mailboxId: string,
  state: BackfillState,
): Promise<void> {
  await db`
    update mailbox
       set backfill_state = ${state},
           backfill_completed_at = ${state === 'complete' ? new Date() : null}
     where id = ${mailboxId}::uuid`;
}

/** The domains this mailbox has learned are automated: seen often, never replied to. */
export async function learnedAutomatedDomains(
  db: Db,
  mailboxId: string,
): Promise<Set<string>> {
  const rows = await db<{ from_domain: string }[]>`
    select from_domain
      from message
     where mailbox_id = ${mailboxId}::uuid and direction = 'inbound' and from_domain is not null
     group by from_domain
    having count(*) >= 10
       and not exists (
         select 1 from message o
          where o.mailbox_id = ${mailboxId}::uuid and o.direction = 'outbound'
            and exists (select 1 from unnest(o.to_addresses) t where t like '%@' || message.from_domain))`;
  return new Set(rows.map((r) => r.from_domain.toLowerCase()));
}
