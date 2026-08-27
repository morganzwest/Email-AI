/**
 * Manifest 12.4, screen 5. Glossary, context notes, and the signature editor.
 */
import { requireMailbox } from '@/lib/mailbox';
import { withUser } from '@/lib/db';
import { KnowledgeEditor, type ContextNoteRow, type GlossaryRow } from '@/components/knowledge-editor';

export const dynamic = 'force-dynamic';

export default async function KnowledgePage() {
  const mailbox = await requireMailbox();

  const data = await withUser(async (tx) => {
    const glossary = await tx<GlossaryRow[]>`
      select id, term, aliases, expansion, definition, scope, never_include
        from glossary_term where mailbox_id = ${mailbox.id} order by term`;
    const notes = await tx<ContextNoteRow[]>`
      select id, title, body, subject_type, never_include
        from context_note where mailbox_id = ${mailbox.id} order by updated_at desc`;
    return { glossary, notes };
  });

  return (
    <div className="h-[calc(100vh-49px)] overflow-y-auto p-5">
      <header className="mb-4 space-y-1">
        <h1 className="text-sm font-medium text-neutral-100">Knowledge</h1>
        <p className="text-xs text-neutral-400">
          Terms and context retrieved at draft time, not dumped into every prompt. Anything marked
          never include still informs classification but will never appear in generated text.
        </p>
      </header>
      <KnowledgeEditor
        mailboxId={mailbox.id}
        glossary={data.glossary}
        notes={data.notes}
        signatureHtml={mailbox.signature_html}
      />
    </div>
  );
}
