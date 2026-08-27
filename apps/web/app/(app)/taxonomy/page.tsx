/**
 * Manifest 12.4, screen 3. The folder tree with each folder's derived purpose.
 *
 * This is where the user corrects the system's understanding rather than
 * correcting individual messages, which is far higher leverage.
 */
import { requireMailbox } from '@/lib/mailbox';
import { withUser } from '@/lib/db';
import { TaxonomyTable, type FolderRow } from '@/components/taxonomy-table';

export const dynamic = 'force-dynamic';

export default async function TaxonomyPage() {
  const mailbox = await requireMailbox();

  const folders = await withUser(async (tx) =>
    tx<FolderRow[]>`
      select f.id, f.path, f.depth, f.purpose, f.purpose_source, f.is_routing_target,
             f.is_frozen, f.filing_mode_override, f.expected_weekly_volume,
             f.profile_confidence::float8 as profile_confidence, f.profiled_at,
             f.total_item_count,
             (select count(*) from routing_decision d
               where d.mailbox_id = f.mailbox_id and d.proposed_folder_id = f.id
                 and d.outcome = 'committed')::int as committed_count,
             (select count(*) from routing_decision d
               where d.mailbox_id = f.mailbox_id and d.proposed_folder_id = f.id
                 and d.outcome = 'undone')::int as undone_count
        from mail_folder f
       where f.mailbox_id = ${mailbox.id}
       order by f.path`,
  );

  return (
    <div className="h-[calc(100vh-49px)] overflow-y-auto p-5">
      <header className="mb-4 space-y-1">
        <h1 className="text-sm font-medium text-neutral-100">Taxonomy</h1>
        <p className="text-xs text-neutral-400">
          Each folder&apos;s purpose is the routing contract. Editing one pins it: the weekly
          profiler will stop overwriting your wording and will treat it as ground truth.
        </p>
      </header>
      <TaxonomyTable mailboxId={mailbox.id} folders={folders} />
    </div>
  );
}
