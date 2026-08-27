'use client';
import { useState, useTransition } from 'react';
import { undoRouting } from '@/actions/triage';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/table';

export interface AuditRow {
  id: string;
  actor: 'system' | 'user';
  action: string;
  entity_type: string;
  entity_id: string | null;
  reversible: boolean;
  reversed_at: string | Date | null;
  created_at: string | Date;
  reasoning: string | null;
  terminating_stage: string | null;
  model: string | null;
  folder_path: string | null;
  subject: string | null;
}

export function ActivityLog(props: { mailboxId: string; entries: AuditRow[] }) {
  const [confirming, setConfirming] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const undo = (id: string) => {
    startTransition(async () => {
      const result = await undoRouting({ mailboxId: props.mailboxId, auditLogId: Number(id) });
      setStatus(
        result.ok
          ? 'Undo queued; the worker will reverse it in Outlook'
          : `Undo failed: ${result.detail ?? result.error}`,
      );
      setConfirming(null);
    });
  };

  return (
    <>
      {status ? <p className="mb-2 text-xs text-neutral-400">{status}</p> : null}
      <Table>
        <THead>
          <TR>
            <TH>When</TH>
            <TH>Action</TH>
            <TH>Subject</TH>
            <TH>Reasoning</TH>
            <TH />
          </TR>
        </THead>
        <TBody>
          {props.entries.map((entry) => (
            <TR key={entry.id}>
              <TD className="whitespace-nowrap text-xs text-neutral-500">
                {new Date(entry.created_at).toISOString().slice(0, 16).replace('T', ' ')}
              </TD>
              <TD className="text-xs">
                <div className="flex flex-wrap items-center gap-1">
                  <Badge variant={entry.actor === 'user' ? 'accent' : 'default'}>
                    {entry.action.replaceAll('_', ' ')}
                  </Badge>
                  {entry.folder_path ? (
                    <span className="font-mono text-neutral-500">{entry.folder_path}</span>
                  ) : null}
                  {entry.reversed_at ? <Badge variant="muted">reversed</Badge> : null}
                </div>
              </TD>
              <TD className="max-w-xs truncate text-xs text-neutral-300">
                {entry.subject ?? '—'}
              </TD>
              <TD className="max-w-md text-xs text-neutral-500">
                {entry.reasoning ?? '—'}
                {entry.model ? (
                  <div className="text-neutral-600">
                    {entry.terminating_stage} · {entry.model}
                  </div>
                ) : null}
              </TD>
              <TD>
                {entry.reversible && entry.reversed_at === null ? (
                  confirming === entry.id ? (
                    <div className="flex items-center gap-1">
                      <Button size="sm" variant="danger" disabled={pending} onClick={() => undo(entry.id)}>
                        Confirm undo
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setConfirming(null)}>
                        Cancel
                      </Button>
                    </div>
                  ) : (
                    <Button size="sm" variant="ghost" onClick={() => setConfirming(entry.id)}>
                      Undo
                    </Button>
                  )
                ) : null}
              </TD>
            </TR>
          ))}
          {props.entries.length === 0 ? (
            <TR>
              <TD colSpan={5} className="py-8 text-center text-xs text-neutral-600">
                Nothing has happened yet.
              </TD>
            </TR>
          ) : null}
        </TBody>
      </Table>
    </>
  );
}
