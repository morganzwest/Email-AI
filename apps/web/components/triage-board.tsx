'use client';
/**
 * The keyboard-driven triage board (manifest 12.4).
 *
 * Full keyboard operation: j/k move within a column, h/l move between columns,
 * e accepts, x rejects or dismisses, ? shows the shortcut list. Triaging fifty
 * items should never require the mouse.
 */
import { useCallback, useEffect, useMemo, useState, useTransition } from 'react';
import Link from 'next/link';
import type { ActionType, AutomationMode, Urgency } from '@mailtriage/contracts';
import { approveRouting, chooseFolder, rejectRouting } from '@/actions/triage';
import { completeAction, dismissAction } from '@/actions/actions';
import { discardDraft } from '@/actions/drafts';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Kbd } from '@/components/ui/kbd';
import { ScrollArea } from '@/components/ui/scroll-area';

export interface UnresolvedRow {
  id: string;
  message_id: string;
  folder_confidence: number | null;
  proposed_categories: string[];
  reasoning: string | null;
  terminating_stage: string;
  outcome: string;
  proposed_path: string | null;
  subject: string | null;
  from_name: string | null;
  from_address: string | null;
  received_at: string | Date | null;
  web_link: string | null;
}

export interface ActionRow {
  id: string;
  message_id: string;
  type: ActionType;
  summary: string;
  urgency: Urgency;
  due_on: string | Date | null;
  status: string;
  subject: string | null;
  from_name: string | null;
  from_address: string | null;
  web_link: string | null;
}

export interface DraftRow {
  id: string;
  message_id: string;
  word_count: number;
  gaps: { marker: string; description: string }[];
  status: string;
  reply_mode: string;
  subject: string | null;
  from_name: string | null;
  from_address: string | null;
}

type ColumnKey = 'unresolved' | 'actions' | 'drafts';
const COLUMNS: ColumnKey[] = ['unresolved', 'actions', 'drafts'];

const URGENCY_VARIANT: Record<Urgency, 'default' | 'accent' | 'warn' | 'danger' | 'muted'> = {
  low: 'muted',
  normal: 'default',
  high: 'warn',
  critical: 'danger',
};

interface Props {
  mailboxId: string;
  automationMode: AutomationMode;
  unresolved: UnresolvedRow[];
  actions: ActionRow[];
  drafts: DraftRow[];
  folders: { id: string; path: string }[];
}

export function TriageBoard(props: Props) {
  const [column, setColumn] = useState<ColumnKey>('unresolved');
  const [index, setIndex] = useState(0);
  const [showHelp, setShowHelp] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const lengths = useMemo(
    () => ({
      unresolved: props.unresolved.length,
      actions: props.actions.length,
      drafts: props.drafts.length,
    }),
    [props.unresolved.length, props.actions.length, props.drafts.length],
  );

  const run = useCallback(
    (label: string, fn: () => Promise<{ ok: boolean; error?: string; detail?: string }>) => {
      startTransition(async () => {
        const result = await fn();
        setMessage(
          result.ok ? `${label} done` : `${label} failed: ${result.detail ?? result.error ?? 'error'}`,
        );
      });
    },
    [],
  );

  const accept = useCallback(() => {
    if (column === 'unresolved') {
      const row = props.unresolved[index];
      if (!row) return;
      run('Approve filing', () =>
        approveRouting({ mailboxId: props.mailboxId, decisionId: row.id }),
      );
    } else if (column === 'actions') {
      const row = props.actions[index];
      if (!row) return;
      run('Complete action', () => completeAction({ mailboxId: props.mailboxId, actionId: row.id }));
    }
  }, [column, index, props, run]);

  const reject = useCallback(() => {
    if (column === 'unresolved') {
      const row = props.unresolved[index];
      if (!row) return;
      run('Reject filing', () => rejectRouting({ mailboxId: props.mailboxId, decisionId: row.id }));
    } else if (column === 'actions') {
      const row = props.actions[index];
      if (!row) return;
      run('Dismiss action', () => dismissAction({ mailboxId: props.mailboxId, actionId: row.id }));
    } else {
      const row = props.drafts[index];
      if (!row) return;
      run('Discard draft', () => discardDraft({ mailboxId: props.mailboxId, draftId: row.id }));
    }
  }, [column, index, props, run]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;

      switch (event.key) {
        case 'j':
          setIndex((i) => Math.min(i + 1, Math.max(0, lengths[column] - 1)));
          break;
        case 'k':
          setIndex((i) => Math.max(0, i - 1));
          break;
        case 'h': {
          const at = COLUMNS.indexOf(column);
          setColumn(COLUMNS[Math.max(0, at - 1)] ?? column);
          setIndex(0);
          break;
        }
        case 'l': {
          const at = COLUMNS.indexOf(column);
          setColumn(COLUMNS[Math.min(COLUMNS.length - 1, at + 1)] ?? column);
          setIndex(0);
          break;
        }
        case 'e':
          accept();
          break;
        case 'x':
          reject();
          break;
        case '?':
          setShowHelp((v) => !v);
          break;
        default:
          return;
      }
      event.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [column, lengths, accept, reject]);

  return (
    <div className="flex h-[calc(100vh-49px)] flex-col">
      <div className="flex items-center gap-3 border-b border-neutral-800 px-5 py-2 text-xs text-neutral-500">
        <span>
          <Kbd>j</Kbd> <Kbd>k</Kbd> move
        </span>
        <span>
          <Kbd>h</Kbd> <Kbd>l</Kbd> column
        </span>
        <span>
          <Kbd>e</Kbd> accept
        </span>
        <span>
          <Kbd>x</Kbd> reject
        </span>
        <span>
          <Kbd>?</Kbd> help
        </span>
        {props.automationMode === 'shadow' ? (
          <Badge variant="warn">
            shadow mode: decisions are recorded, nothing is written to Outlook
          </Badge>
        ) : null}
        {message ? <span className="ml-auto text-neutral-400">{message}</span> : null}
        {pending ? <span className="ml-auto text-neutral-500">working…</span> : null}
      </div>

      {showHelp ? (
        <div className="border-b border-neutral-800 bg-neutral-900 px-5 py-3 text-xs text-neutral-400">
          <p className="mb-1 font-medium text-neutral-200">Keyboard</p>
          <p>
            j / k next and previous item. h / l previous and next column. e accepts the highlighted
            item: approve a filing, complete an action. x rejects it: reject a filing, dismiss an
            action, discard a draft. ? toggles this panel.
          </p>
        </div>
      ) : null}

      <div className="grid flex-1 grid-cols-1 gap-px overflow-hidden bg-neutral-800 lg:grid-cols-3">
        <Column
          title="Unresolved"
          count={props.unresolved.length}
          active={column === 'unresolved'}
        >
          {props.unresolved.map((row, i) => (
            <Item key={row.id} selected={column === 'unresolved' && i === index}>
              <div className="flex items-start justify-between gap-2">
                <span className="truncate text-sm text-neutral-100">
                  {row.subject ?? '(no subject)'}
                </span>
                <Badge variant={confidenceVariant(row.folder_confidence)}>
                  {row.folder_confidence === null
                    ? 'no confidence'
                    : `${Math.round(row.folder_confidence * 100)}% confident`}
                </Badge>
              </div>
              <p className="truncate text-xs text-neutral-500">
                {row.from_name ?? row.from_address ?? 'unknown sender'}
              </p>
              <p className="text-xs text-neutral-400">
                proposed: {row.proposed_path ?? 'no folder chosen'}
              </p>
              {row.reasoning ? (
                <p className="text-xs text-neutral-500">{row.reasoning}</p>
              ) : null}
              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                <Badge variant="muted">{row.terminating_stage}</Badge>
                {row.proposed_categories.map((c) => (
                  <Badge key={c}>{c}</Badge>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-1.5 pt-2">
                <Button
                  size="sm"
                  disabled={pending || row.proposed_path === null}
                  onClick={() =>
                    run('Approve filing', () =>
                      approveRouting({ mailboxId: props.mailboxId, decisionId: row.id }),
                    )
                  }
                >
                  Approve
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={pending}
                  onClick={() =>
                    run('Reject filing', () =>
                      rejectRouting({ mailboxId: props.mailboxId, decisionId: row.id }),
                    )
                  }
                >
                  Reject
                </Button>
                <select
                  className="h-7 rounded border border-neutral-700 bg-neutral-900 px-1 text-xs text-neutral-300"
                  defaultValue=""
                  disabled={pending}
                  onChange={(event) => {
                    const folderId = event.target.value;
                    if (folderId === '') return;
                    run('Choose folder', () =>
                      chooseFolder({
                        mailboxId: props.mailboxId,
                        decisionId: row.id,
                        folderId,
                      }),
                    );
                  }}
                >
                  <option value="">File elsewhere…</option>
                  {props.folders.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.path}
                    </option>
                  ))}
                </select>
                {row.web_link ? (
                  <a
                    className="text-xs text-sky-400 hover:underline"
                    href={row.web_link}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Open in Outlook
                  </a>
                ) : null}
              </div>
            </Item>
          ))}
          {props.unresolved.length === 0 ? <Empty>Nothing waiting on a filing decision.</Empty> : null}
        </Column>

        <Column title="Actions" count={props.actions.length} active={column === 'actions'}>
          {props.actions.map((row, i) => (
            <Item key={row.id} selected={column === 'actions' && i === index}>
              <div className="flex items-start justify-between gap-2">
                <span className="truncate text-sm text-neutral-100">{row.summary}</span>
                <Badge variant={URGENCY_VARIANT[row.urgency]}>{row.urgency}</Badge>
              </div>
              <p className="truncate text-xs text-neutral-500">
                {row.subject ?? '(no subject)'} · {row.from_name ?? row.from_address ?? 'unknown'}
              </p>
              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                <Badge variant="muted">{row.type}</Badge>
                {row.due_on ? <Badge variant="warn">due {formatDate(row.due_on)}</Badge> : null}
              </div>
              <div className="flex items-center gap-1.5 pt-2">
                <Button
                  size="sm"
                  disabled={pending}
                  onClick={() =>
                    run('Complete action', () =>
                      completeAction({ mailboxId: props.mailboxId, actionId: row.id }),
                    )
                  }
                >
                  Done
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={pending}
                  onClick={() =>
                    run('Dismiss action', () =>
                      dismissAction({ mailboxId: props.mailboxId, actionId: row.id }),
                    )
                  }
                >
                  Dismiss
                </Button>
              </div>
            </Item>
          ))}
          {props.actions.length === 0 ? <Empty>No open actions.</Empty> : null}
        </Column>

        <Column title="Drafts" count={props.drafts.length} active={column === 'drafts'}>
          {props.drafts.map((row, i) => (
            <Item key={row.id} selected={column === 'drafts' && i === index}>
              <div className="flex items-start justify-between gap-2">
                <span className="truncate text-sm text-neutral-100">
                  {row.subject ?? '(no subject)'}
                </span>
                <Badge variant="muted">{row.word_count} words</Badge>
              </div>
              <p className="truncate text-xs text-neutral-500">
                to {row.from_name ?? row.from_address ?? 'unknown'} · {row.reply_mode}
              </p>
              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                <Badge variant={row.status === 'edited' ? 'accent' : 'default'}>{row.status}</Badge>
                {row.gaps.length > 0 ? (
                  <Badge variant="warn">{row.gaps.length} gaps to fill</Badge>
                ) : null}
              </div>
              <div className="flex items-center gap-1.5 pt-2">
                <Link href={`/drafts/${row.id}`}>
                  <Button size="sm">Review</Button>
                </Link>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={pending}
                  onClick={() =>
                    run('Discard draft', () =>
                      discardDraft({ mailboxId: props.mailboxId, draftId: row.id }),
                    )
                  }
                >
                  Discard
                </Button>
              </div>
            </Item>
          ))}
          {props.drafts.length === 0 ? <Empty>No drafts awaiting review.</Empty> : null}
        </Column>
      </div>
    </div>
  );
}

function confidenceVariant(value: number | null): 'default' | 'warn' | 'danger' {
  if (value === null) return 'danger';
  if (value >= 0.85) return 'default';
  if (value >= 0.6) return 'warn';
  return 'danger';
}

function formatDate(value: string | Date): string {
  const date = typeof value === 'string' ? new Date(value) : value;
  return date.toISOString().slice(0, 10);
}

function Column(props: {
  title: string;
  count: number;
  active: boolean;
  children: React.ReactNode;
}) {
  return (
    <section className="flex min-h-0 flex-col bg-neutral-950">
      <header
        className={`flex items-center gap-2 border-b px-4 py-2 ${
          props.active ? 'border-sky-700 bg-neutral-900' : 'border-neutral-800'
        }`}
      >
        <h2 className="text-xs font-medium uppercase tracking-wide text-neutral-300">
          {props.title}
        </h2>
        <Badge variant="muted">{props.count}</Badge>
        {props.active ? <Badge variant="accent">focused</Badge> : null}
      </header>
      <ScrollArea className="flex-1 p-3">
        <div className="space-y-2">{props.children}</div>
      </ScrollArea>
    </section>
  );
}

function Item(props: { selected: boolean; children: React.ReactNode }) {
  return (
    <article
      className={`space-y-1 rounded-md border p-3 ${
        props.selected
          ? 'border-sky-700 bg-neutral-900'
          : 'border-neutral-800 bg-neutral-900/40'
      }`}
    >
      {props.children}
    </article>
  );
}

function Empty(props: { children: React.ReactNode }) {
  return <p className="px-1 py-6 text-center text-xs text-neutral-600">{props.children}</p>;
}
