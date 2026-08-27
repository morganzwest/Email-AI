'use client';
/**
 * Draft review, manifest 12.4 screen 2.
 *
 * Every edit is diffed against the generated text and stored, which is the
 * strongest style signal the system gets. Gap markers render as highlighted
 * chips rather than as text the user might accidentally send.
 */
import { useState, useTransition } from 'react';
import { acceptDraft, discardDraft, regenerateDraft, saveDraftEdit } from '@/actions/drafts';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';

export interface DraftDetail {
  id: string;
  message_id: string;
  body_text: string;
  edited_body_text: string | null;
  word_count: number;
  gaps: { marker: string; description: string }[];
  status: string;
  reply_mode: string;
  model: string;
  style_profile_version: number;
  edit_distance: number | null;
  subject: string | null;
  from_name: string | null;
  from_address: string | null;
  conversation_id: string | null;
  web_link: string | null;
}

export interface ThreadTurn {
  id: string;
  subject: string | null;
  from_name: string | null;
  from_address: string | null;
  body_text: string | null;
  at: string | Date | null;
  direction: 'inbound' | 'outbound';
}

const GAP_PATTERN = /(\[\[needs:[^\]]*\]\])/g;
// A separate non-global copy: .test() on a /g regex carries lastIndex between
// calls and would skip every other marker.
const IS_GAP = /^\[\[needs:[^\]]*\]\]$/;

export function DraftReview(props: {
  mailboxId: string;
  ownerAddress: string;
  draft: DraftDetail;
  thread: ThreadTurn[];
}) {
  const [body, setBody] = useState(props.draft.edited_body_text ?? props.draft.body_text);
  const [instruction, setInstruction] = useState('');
  const [status, setStatus] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const dirty = body !== (props.draft.edited_body_text ?? props.draft.body_text);
  const gapCount = (body.match(GAP_PATTERN) ?? []).length;

  const run = (label: string, fn: () => Promise<{ ok: boolean; error?: string; detail?: string }>) => {
    startTransition(async () => {
      const result = await fn();
      setStatus(result.ok ? `${label} done` : `${label} failed: ${result.detail ?? result.error}`);
    });
  };

  return (
    <div className="flex h-[calc(100vh-49px)] flex-col">
      <header className="flex flex-wrap items-center gap-2 border-b border-neutral-800 px-5 py-2">
        <h1 className="text-sm text-neutral-100">{props.draft.subject ?? '(no subject)'}</h1>
        <Badge variant="muted">{props.draft.reply_mode}</Badge>
        <Badge variant="muted">{props.draft.model}</Badge>
        <Badge variant="muted">style v{props.draft.style_profile_version}</Badge>
        {gapCount > 0 ? <Badge variant="warn">{gapCount} gaps to fill</Badge> : null}
        {props.draft.edit_distance !== null ? (
          <Badge variant="accent">
            edit distance {props.draft.edit_distance.toFixed(2)}
          </Badge>
        ) : null}
        {status ? <span className="ml-auto text-xs text-neutral-400">{status}</span> : null}
      </header>

      <div className="grid flex-1 grid-cols-1 gap-px overflow-hidden bg-neutral-800 lg:grid-cols-2">
        <ScrollArea className="bg-neutral-950 p-4">
          <h2 className="mb-3 text-xs font-medium uppercase tracking-wide text-neutral-400">
            Thread
          </h2>
          <div className="space-y-3">
            {props.thread.map((turn) => (
              <article key={turn.id} className="rounded-md border border-neutral-800 p-3">
                <div className="flex items-center gap-2 text-xs text-neutral-500">
                  <Badge variant={turn.direction === 'outbound' ? 'accent' : 'muted'}>
                    {turn.direction === 'outbound' ? 'you' : 'them'}
                  </Badge>
                  <span>{turn.from_name ?? turn.from_address ?? 'unknown'}</span>
                  {turn.at ? <span>{formatWhen(turn.at)}</span> : null}
                </div>
                <p className="mt-2 whitespace-pre-wrap text-sm text-neutral-300">
                  {turn.body_text ?? '(body purged under the retention policy)'}
                </p>
              </article>
            ))}
            {props.thread.length === 0 ? (
              <p className="text-xs text-neutral-600">No thread history retained.</p>
            ) : null}
          </div>
        </ScrollArea>

        <div className="flex min-h-0 flex-col bg-neutral-950 p-4">
          <h2 className="mb-3 text-xs font-medium uppercase tracking-wide text-neutral-400">
            Draft
          </h2>

          {props.draft.gaps.length > 0 ? (
            <div className="mb-3 space-y-1 rounded-md border border-amber-900 bg-amber-950/40 p-3">
              <p className="text-xs font-medium text-amber-300">
                The model flagged missing information rather than inventing it
              </p>
              {props.draft.gaps.map((gap) => (
                <p key={gap.marker} className="text-xs text-amber-200/80">
                  {gap.description}
                </p>
              ))}
            </div>
          ) : null}

          <GapPreview body={body} />

          <textarea
            className="min-h-0 flex-1 resize-none rounded-md border border-neutral-800 bg-neutral-900 p-3 font-mono text-sm text-neutral-200"
            value={body}
            spellCheck
            onChange={(event) => setBody(event.target.value)}
          />

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button
              disabled={pending || !dirty}
              onClick={() =>
                run('Save edit', () =>
                  saveDraftEdit({
                    mailboxId: props.mailboxId,
                    draftId: props.draft.id,
                    bodyText: body,
                  }),
                )
              }
            >
              Save edit
            </Button>
            <Button
              variant="outline"
              disabled={pending}
              onClick={() =>
                run('Accept', () =>
                  acceptDraft({ mailboxId: props.mailboxId, draftId: props.draft.id }),
                )
              }
            >
              Accept
            </Button>
            <Button
              variant="danger"
              disabled={pending}
              onClick={() =>
                run('Discard', () =>
                  discardDraft({ mailboxId: props.mailboxId, draftId: props.draft.id }),
                )
              }
            >
              Discard
            </Button>
            {props.draft.web_link ? (
              <a
                className="text-xs text-sky-400 hover:underline"
                href={props.draft.web_link}
                target="_blank"
                rel="noreferrer"
              >
                Open the original in Outlook
              </a>
            ) : null}
          </div>

          <div className="mt-3 flex items-center gap-2">
            <input
              className="h-8 flex-1 rounded-md border border-neutral-800 bg-neutral-900 px-2 text-sm text-neutral-200"
              placeholder="Regenerate with one line of direction, e.g. shorter and firmer on the date"
              value={instruction}
              onChange={(event) => setInstruction(event.target.value)}
            />
            <Button
              variant="outline"
              disabled={pending}
              onClick={() =>
                run('Regenerate', () =>
                  regenerateDraft({
                    mailboxId: props.mailboxId,
                    draftId: props.draft.id,
                    ...(instruction === '' ? {} : { instruction }),
                  }),
                )
              }
            >
              Regenerate
            </Button>
          </div>

          <p className="mt-2 text-xs text-neutral-600">
            The draft already exists in your Outlook Drafts folder. Nothing here sends mail; the
            system has no send path.
          </p>
        </div>
      </div>
    </div>
  );
}

/** Renders the body with gap markers as chips so they are impossible to miss. */
function GapPreview({ body }: { body: string }) {
  const parts = body.split(GAP_PATTERN);
  if (parts.length === 1) return null;
  return (
    <div className="mb-3 max-h-32 overflow-y-auto rounded-md border border-neutral-800 bg-neutral-900/60 p-3 text-sm leading-relaxed text-neutral-300">
      {parts.map((part, i) =>
        IS_GAP.test(part) ? (
          <mark
            key={`${part}-${i}`}
            className="mx-0.5 rounded bg-amber-900/60 px-1 text-amber-200"
          >
            {part.replace(/^\[\[needs:\s*/, '').replace(/\]\]$/, '')}
          </mark>
        ) : (
          <span key={`text-${i}`}>{part}</span>
        ),
      )}
    </div>
  );
}

function formatWhen(value: string | Date): string {
  const date = typeof value === 'string' ? new Date(value) : value;
  return date.toISOString().slice(0, 16).replace('T', ' ');
}
