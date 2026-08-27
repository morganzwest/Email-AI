/**
 * Manifest 12.4, screen 7. Filing mode, retention, the automation promotion
 * gate, and disconnect.
 */
import { SHADOW_PERIOD_DAYS } from '@mailtriage/contracts';
import { requireMailbox } from '@/lib/mailbox';
import { withUser } from '@/lib/db';
import { SettingsPanel } from '@/components/settings-panel';

export const dynamic = 'force-dynamic';

export default async function SettingsPage() {
  const mailbox = await requireMailbox();

  // Filing precision on this mailbox: auto-committed moves not subsequently
  // reversed. This is the number that gates promotion (architecture spec 15).
  const precision = await withUser(async (tx) => {
    const [row] = await tx<{ committed: string; undone: string }[]>`
      select count(*) filter (where outcome = 'committed') as committed,
             count(*) filter (where outcome = 'undone') as undone
        from routing_decision
       where mailbox_id = ${mailbox.id}
         and created_at > now() - interval '7 days'`;
    const committed = Number(row?.committed ?? 0);
    const undone = Number(row?.undone ?? 0);
    return committed + undone === 0 ? null : committed / (committed + undone);
  });

  return (
    <div className="h-[calc(100vh-49px)] overflow-y-auto p-5">
      <header className="mb-4 space-y-1">
        <h1 className="text-sm font-medium text-neutral-100">Settings</h1>
        <p className="text-xs text-neutral-400">
          Every new mailbox spends its first {SHADOW_PERIOD_DAYS} days in shadow mode: the system
          classifies, records, and shows its decisions but writes nothing to Outlook.
        </p>
      </header>
      <SettingsPanel
        mailboxId={mailbox.id}
        filingMode={mailbox.filing_mode}
        automationMode={mailbox.automation_mode}
        retentionDays={mailbox.body_retention_days}
        draftingEnabled={mailbox.drafting_enabled}
        shadowUntil={mailbox.shadow_until ? mailbox.shadow_until.toISOString() : null}
        filingPrecision={precision}
      />
    </div>
  );
}
