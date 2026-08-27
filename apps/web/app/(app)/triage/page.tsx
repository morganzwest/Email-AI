/**
 * Manifest 12.4, screen 1. Three columns: unresolved, actions, drafts.
 *
 * RSC does the reads; the keyboard board is a client component below it. This
 * screen is the product; everything else is configuration.
 */
import { requireMailbox } from '@/lib/mailbox';
import { withUser } from '@/lib/db';
import { TriageBoard, type ActionRow, type DraftRow, type UnresolvedRow } from '@/components/triage-board';

export const dynamic = 'force-dynamic';

async function loadBoard(mailboxId: string): Promise<{
  unresolved: UnresolvedRow[];
  actions: ActionRow[];
  drafts: DraftRow[];
  folders: { id: string; path: string }[];
}> {
  return withUser(async (tx) => {
    const unresolved = await tx<UnresolvedRow[]>`
      select d.id, d.message_id, d.folder_confidence::float8 as folder_confidence,
             d.proposed_categories, d.reasoning, d.terminating_stage, d.outcome,
             f.path as proposed_path, m.subject, m.from_name, m.from_address,
             m.received_at, m.web_link
        from routing_decision d
        join message m on m.mailbox_id = d.mailbox_id and m.id = d.message_id
        left join mail_folder f on f.id = d.proposed_folder_id
       where d.mailbox_id = ${mailboxId} and d.outcome in ('review','shadow')
         and not m.is_deleted
       order by d.created_at desc
       limit 100`;

    const actions = await tx<ActionRow[]>`
      select a.id, a.message_id, a.type, a.summary, a.urgency, a.due_on, a.status,
             m.subject, m.from_name, m.from_address, m.web_link
        from action_item a
        join message m on m.mailbox_id = a.mailbox_id and m.id = a.message_id
       where a.mailbox_id = ${mailboxId} and a.status in ('open','in_progress')
       order by case a.urgency
                  when 'critical' then 0 when 'high' then 1
                  when 'normal' then 2 else 3 end,
                a.due_on nulls last, a.created_at
       limit 100`;

    const drafts = await tx<DraftRow[]>`
      select d.id, d.message_id, d.word_count, d.gaps, d.status, d.reply_mode,
             m.subject, m.from_name, m.from_address
        from draft d
        join message m on m.mailbox_id = d.mailbox_id and m.id = d.message_id
       where d.mailbox_id = ${mailboxId}
         and d.status in ('generated','written_to_outlook','edited')
       order by d.created_at desc
       limit 100`;

    const folders = await tx<{ id: string; path: string }[]>`
      select id, path from mail_folder
       where mailbox_id = ${mailboxId} and is_routing_target and not is_frozen
       order by path`;

    return { unresolved, actions, drafts, folders };
  });
}

export default async function TriagePage() {
  const mailbox = await requireMailbox();
  const board = await loadBoard(mailbox.id);

  return (
    <TriageBoard
      mailboxId={mailbox.id}
      automationMode={mailbox.automation_mode}
      unresolved={board.unresolved}
      actions={board.actions}
      drafts={board.drafts}
      folders={board.folders}
    />
  );
}
