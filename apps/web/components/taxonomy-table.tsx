'use client';
import { useState, useTransition } from 'react';
import type { FilingMode } from '@mailtriage/contracts';
import {
  editFolderPurpose,
  freezeFolder,
  reprofileFolder,
  setFolderFilingMode,
  setRoutingTarget,
} from '@/actions/taxonomy';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/table';

export interface FolderRow {
  id: string;
  path: string;
  depth: number;
  purpose: string | null;
  purpose_source: 'none' | 'model' | 'user';
  is_routing_target: boolean;
  is_frozen: boolean;
  filing_mode_override: FilingMode | null;
  expected_weekly_volume: number | null;
  profile_confidence: number | null;
  profiled_at: string | Date | null;
  total_item_count: number | null;
  committed_count: number;
  undone_count: number;
}

export function TaxonomyTable(props: { mailboxId: string; folders: FolderRow[] }) {
  const [editing, setEditing] = useState<string | null>(null);
  const [draftPurpose, setDraftPurpose] = useState('');
  const [status, setStatus] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const run = (label: string, fn: () => Promise<{ ok: boolean; error?: string }>) => {
    startTransition(async () => {
      const result = await fn();
      setStatus(result.ok ? `${label} saved` : `${label} failed: ${result.error}`);
    });
  };

  return (
    <>
      {status ? <p className="mb-2 text-xs text-neutral-400">{status}</p> : null}
      <Table>
        <THead>
          <TR>
            <TH>Folder</TH>
            <TH>Purpose</TH>
            <TH>Accuracy</TH>
            <TH>Volume</TH>
            <TH>State</TH>
            <TH>Filing</TH>
            <TH />
          </TR>
        </THead>
        <TBody>
          {props.folders.map((folder) => {
            const total = folder.committed_count + folder.undone_count;
            // Filing precision: auto-committed moves not subsequently reversed.
            const precision = total === 0 ? null : folder.committed_count / total;
            return (
              <TR key={folder.id}>
                <TD>
                  <span
                    className="font-mono text-xs text-neutral-200"
                    style={{ paddingLeft: `${folder.depth * 12}px` }}
                  >
                    {folder.path}
                  </span>
                </TD>
                <TD className="max-w-md">
                  {editing === folder.id ? (
                    <div className="space-y-1">
                      <textarea
                        className="w-full rounded border border-neutral-700 bg-neutral-900 p-2 text-xs text-neutral-200"
                        rows={3}
                        value={draftPurpose}
                        onChange={(event) => setDraftPurpose(event.target.value)}
                      />
                      <div className="flex gap-1">
                        <Button
                          size="sm"
                          disabled={pending || draftPurpose.trim() === ''}
                          onClick={() => {
                            run('Purpose', () =>
                              editFolderPurpose({
                                mailboxId: props.mailboxId,
                                folderId: folder.id,
                                purpose: draftPurpose,
                              }),
                            );
                            setEditing(null);
                          }}
                        >
                          Save
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                          Cancel
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <button
                      className="text-left text-xs text-neutral-300 hover:text-neutral-100"
                      onClick={() => {
                        setEditing(folder.id);
                        setDraftPurpose(folder.purpose ?? '');
                      }}
                    >
                      {folder.purpose ?? 'Not yet profiled. Click to describe this folder.'}
                    </button>
                  )}
                  <div className="mt-1 flex gap-1">
                    <Badge variant={folder.purpose_source === 'user' ? 'accent' : 'muted'}>
                      {folder.purpose_source === 'user' ? 'yours' : folder.purpose_source}
                    </Badge>
                    {folder.profile_confidence !== null ? (
                      <Badge variant="muted">
                        profile {Math.round(folder.profile_confidence * 100)}%
                      </Badge>
                    ) : null}
                  </div>
                </TD>
                <TD className="text-xs">
                  {precision === null ? (
                    <span className="text-neutral-600">no filings yet</span>
                  ) : (
                    <Badge variant={precision >= 0.92 ? 'default' : 'warn'}>
                      {Math.round(precision * 100)}% kept ({total})
                    </Badge>
                  )}
                </TD>
                <TD className="text-xs text-neutral-400">
                  {folder.expected_weekly_volume ?? '–'}/wk
                  <div className="text-neutral-600">{folder.total_item_count ?? '?'} items</div>
                </TD>
                <TD className="space-y-1 text-xs">
                  <label className="flex items-center gap-1 text-neutral-400">
                    <input
                      type="checkbox"
                      checked={folder.is_routing_target}
                      disabled={pending}
                      onChange={(event) =>
                        run('Routing target', () =>
                          setRoutingTarget({
                            mailboxId: props.mailboxId,
                            folderId: folder.id,
                            isRoutingTarget: event.target.checked,
                          }),
                        )
                      }
                    />
                    routing target
                  </label>
                  <label className="flex items-center gap-1 text-neutral-400">
                    <input
                      type="checkbox"
                      checked={folder.is_frozen}
                      disabled={pending}
                      onChange={(event) =>
                        run('Freeze', () =>
                          freezeFolder({
                            mailboxId: props.mailboxId,
                            folderId: folder.id,
                            isFrozen: event.target.checked,
                          }),
                        )
                      }
                    />
                    frozen
                  </label>
                </TD>
                <TD>
                  <select
                    className="h-7 rounded border border-neutral-700 bg-neutral-900 px-1 text-xs text-neutral-300"
                    value={folder.filing_mode_override ?? ''}
                    disabled={pending}
                    onChange={(event) =>
                      run('Filing mode', () =>
                        setFolderFilingMode({
                          mailboxId: props.mailboxId,
                          folderId: folder.id,
                          mode: event.target.value === '' ? null : (event.target.value as FilingMode),
                        }),
                      )
                    }
                  >
                    <option value="">mailbox default</option>
                    <option value="immediate">immediate</option>
                    <option value="deferred">deferred</option>
                    <option value="confirm">confirm</option>
                  </select>
                </TD>
                <TD>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={pending}
                    onClick={() =>
                      run('Reprofile', () =>
                        reprofileFolder({ mailboxId: props.mailboxId, folderId: folder.id }),
                      )
                    }
                  >
                    Reprofile
                  </Button>
                </TD>
              </TR>
            );
          })}
        </TBody>
      </Table>
    </>
  );
}
