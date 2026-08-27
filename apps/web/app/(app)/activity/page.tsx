/**
 * Manifest 12.4, screen 6. Chronological log of every automated action with the
 * reasoning, an undo control that reverses the Graph mutation, and connection
 * health for the subscription and delta sync.
 */
import { requireMailbox } from '@/lib/mailbox';
import { withUser } from '@/lib/db';
import { Badge } from '@/components/ui/badge';
import { ActivityLog, type AuditRow } from '@/components/activity-log';

export const dynamic = 'force-dynamic';

interface HealthRow {
  subscription_status: string | null;
  subscription_expires_at: Date | null;
  last_notification_at: Date | null;
  last_delta_at: Date | null;
  failing_scopes: number;
}

export default async function ActivityPage() {
  const mailbox = await requireMailbox();

  const data = await withUser(async (tx) => {
    const entries = await tx<AuditRow[]>`
      select a.id::text as id, a.actor, a.action, a.entity_type, a.entity_id,
             a.reversible, a.reversed_at, a.created_at,
             d.reasoning, d.terminating_stage, d.model,
             f.path as folder_path, m.subject
        from audit_log a
        left join message m on m.mailbox_id = a.mailbox_id and a.entity_type = 'message'
                           and m.id::text = a.entity_id
        left join routing_decision d on d.mailbox_id = a.mailbox_id
                                    and d.message_id::text = a.entity_id
                                    and d.outcome = 'committed'
        left join mail_folder f on f.id = d.proposed_folder_id
       where a.mailbox_id = ${mailbox.id}
       order by a.created_at desc
       limit 200`;

    const [health] = await tx<HealthRow[]>`
      select (select status from graph_subscription
               where mailbox_id = ${mailbox.id} order by created_at desc limit 1) as subscription_status,
             (select expires_at from graph_subscription
               where mailbox_id = ${mailbox.id} order by created_at desc limit 1) as subscription_expires_at,
             (select max(last_notification_at) from graph_subscription
               where mailbox_id = ${mailbox.id}) as last_notification_at,
             (select max(last_success_at) from sync_state
               where mailbox_id = ${mailbox.id}) as last_delta_at,
             (select count(*)::int from sync_state
               where mailbox_id = ${mailbox.id} and consecutive_failures > 0) as failing_scopes`;

    return { entries, health: health ?? null };
  });

  return (
    <div className="h-[calc(100vh-49px)] overflow-y-auto p-5">
      <header className="mb-4 space-y-2">
        <h1 className="text-sm font-medium text-neutral-100">Activity</h1>
        <div className="flex flex-wrap gap-2 text-xs">
          <Badge variant={data.health?.subscription_status === 'active' ? 'default' : 'danger'}>
            subscription {data.health?.subscription_status ?? 'none'}
          </Badge>
          <Badge variant="muted">
            last webhook {formatAgo(data.health?.last_notification_at ?? null)}
          </Badge>
          <Badge variant={data.health?.last_delta_at ? 'default' : 'warn'}>
            last delta {formatAgo(data.health?.last_delta_at ?? null)}
          </Badge>
          {(data.health?.failing_scopes ?? 0) > 0 ? (
            <Badge variant="danger">{data.health?.failing_scopes} sync scopes failing</Badge>
          ) : null}
        </div>
        <p className="text-xs text-neutral-400">
          Delta reconciliation is authoritative; a quiet webhook is a latency problem, not a
          correctness one.
        </p>
      </header>
      <ActivityLog mailboxId={mailbox.id} entries={data.entries} />
    </div>
  );
}

function formatAgo(value: Date | null): string {
  if (!value) return 'never';
  const minutes = Math.round((Date.now() - new Date(value).getTime()) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}
