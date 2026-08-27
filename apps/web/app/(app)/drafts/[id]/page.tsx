/**
 * Manifest 12.4, screen 2. Split pane: the original thread on the left, the
 * editable draft on the right, gap markers as inline chips.
 */
import { notFound } from 'next/navigation';
import { requireMailbox } from '@/lib/mailbox';
import { withUser } from '@/lib/db';
import { DraftReview, type DraftDetail, type ThreadTurn } from '@/components/draft-review';

export const dynamic = 'force-dynamic';

export default async function DraftPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const mailbox = await requireMailbox();

  const data = await withUser(async (tx) => {
    const [draft] = await tx<DraftDetail[]>`
      select d.id, d.message_id, d.body_text, d.edited_body_text, d.word_count, d.gaps,
             d.status, d.reply_mode, d.model, d.style_profile_version,
             d.edit_distance::float8 as edit_distance,
             m.subject, m.from_name, m.from_address, m.conversation_id, m.web_link
        from draft d
        join message m on m.mailbox_id = d.mailbox_id and m.id = d.message_id
       where d.id = ${id} and d.mailbox_id = ${mailbox.id}`;
    if (!draft) return null;

    const thread = await tx<ThreadTurn[]>`
      select id, subject, from_name, from_address, body_text,
             coalesce(received_at, sent_at) as at, direction
        from message
       where mailbox_id = ${mailbox.id}
         and conversation_id is not distinct from ${draft.conversation_id}
       order by coalesce(received_at, sent_at) asc
       limit 20`;

    return { draft, thread };
  });

  if (!data) notFound();

  return (
    <DraftReview
      mailboxId={mailbox.id}
      ownerAddress={mailbox.upn}
      draft={data.draft}
      thread={data.thread}
    />
  );
}
