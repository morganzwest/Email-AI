'use client';
import { useState, useTransition } from 'react';
import type { AutomationMode, FilingMode } from '@mailtriage/contracts';
import {
  disconnectMailbox,
  promoteAutomationMode,
  updateFilingMode,
  updateRetention,
  updateSettings,
} from '@/actions/mailbox';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

const FILING_MODES: { value: FilingMode; label: string; detail: string }[] = [
  {
    value: 'immediate',
    label: 'Immediate',
    detail:
      'Classify and move on arrival regardless of read state. Highest value, highest risk: mail leaves the Inbox before you have seen it.',
  },
  {
    value: 'deferred',
    label: 'Deferred move (recommended)',
    detail:
      'Apply the category immediately, queue the move, and execute it once the message is read and carries no open action. The Inbox stays the single source of truth for unseen work.',
  },
  {
    value: 'confirm',
    label: 'Manual confirm',
    detail:
      'Every move is proposed in Triage and approved by you. Safe, but reintroduces the labour the system exists to remove.',
  },
];

const PROMOTION_THRESHOLD = 0.92;

export function SettingsPanel(props: {
  mailboxId: string;
  filingMode: FilingMode;
  automationMode: AutomationMode;
  retentionDays: number;
  draftingEnabled: boolean;
  shadowUntil: string | null;
  filingPrecision: number | null;
}) {
  const [retention, setRetention] = useState(props.retentionDays);
  const [confirmingRetention, setConfirmingRetention] = useState(false);
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const shadowActive = props.shadowUntil !== null && new Date(props.shadowUntil) > new Date();
  const meetsThreshold =
    props.filingPrecision !== null && props.filingPrecision >= PROMOTION_THRESHOLD;

  const run = (label: string, fn: () => Promise<{ ok: boolean; error?: string; detail?: string }>) => {
    startTransition(async () => {
      const result = await fn();
      setStatus(result.ok ? `${label} saved` : `${label} failed: ${result.detail ?? result.error}`);
    });
  };

  return (
    <div className="grid max-w-3xl gap-4">
      {status ? <p className="text-xs text-neutral-400">{status}</p> : null}

      <Card>
        <CardHeader>
          <CardTitle>Filing mode</CardTitle>
          <CardDescription>
            Categories always commit immediately and are non-destructive. This setting governs only
            when the move happens.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          {FILING_MODES.map((mode) => (
            <label
              key={mode.value}
              className="flex cursor-pointer gap-2 rounded border border-neutral-800 p-2 text-xs"
            >
              <input
                type="radio"
                name="filing-mode"
                className="mt-0.5"
                checked={props.filingMode === mode.value}
                disabled={pending}
                onChange={() =>
                  run('Filing mode', () =>
                    updateFilingMode({ mailboxId: props.mailboxId, mode: mode.value }),
                  )
                }
              />
              <span>
                <span className="block text-neutral-200">{mode.label}</span>
                <span className="block text-neutral-500">{mode.detail}</span>
              </span>
            </label>
          ))}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Automation mode</CardTitle>
          <CardDescription>
            Trust is earned per mailbox, not per product. Promotion is gated on this mailbox&apos;s
            own filing precision.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={props.automationMode === 'auto' ? 'accent' : 'default'}>
              currently {props.automationMode}
            </Badge>
            {props.filingPrecision === null ? (
              <Badge variant="muted">no filings measured yet</Badge>
            ) : (
              <Badge variant={meetsThreshold ? 'default' : 'warn'}>
                filing precision {Math.round(props.filingPrecision * 100)}% over 7 days
              </Badge>
            )}
            {shadowActive ? (
              <Badge variant="warn">
                shadow until {new Date(props.shadowUntil ?? '').toISOString().slice(0, 10)}
              </Badge>
            ) : null}
          </div>
          <div className="flex flex-wrap gap-2">
            {(['shadow', 'assist', 'auto'] as AutomationMode[]).map((mode) => (
              <Button
                key={mode}
                size="sm"
                variant={props.automationMode === mode ? 'default' : 'outline'}
                disabled={
                  pending ||
                  props.automationMode === mode ||
                  (mode !== 'shadow' && shadowActive) ||
                  (mode === 'auto' && !meetsThreshold)
                }
                onClick={() =>
                  run('Automation mode', () =>
                    promoteAutomationMode({ mailboxId: props.mailboxId, mode }),
                  )
                }
              >
                {mode}
              </Button>
            ))}
          </div>
          {!meetsThreshold && !shadowActive ? (
            <p className="text-neutral-500">
              Auto stays locked until filing precision on this mailbox clears{' '}
              {Math.round(PROMOTION_THRESHOLD * 100)}%.
            </p>
          ) : null}
          <label className="flex items-center gap-2 text-neutral-400">
            <input
              type="checkbox"
              checked={props.draftingEnabled}
              disabled={pending}
              onChange={(event) =>
                run('Drafting', () =>
                  updateSettings({
                    mailboxId: props.mailboxId,
                    draftingEnabled: event.target.checked,
                  }),
                )
              }
            />
            generate reply drafts
          </label>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Retention</CardTitle>
          <CardDescription>
            Message bodies are purged on this schedule. Metadata, embeddings and derived features
            are kept indefinitely.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2 text-xs">
          <div className="flex items-center gap-3">
            <input
              type="range"
              min={14}
              max={90}
              value={retention}
              disabled={pending}
              className="flex-1"
              onChange={(event) => {
                setRetention(Number(event.target.value));
                setConfirmingRetention(false);
              }}
            />
            <span className="w-16 text-neutral-200">{retention} days</span>
          </div>
          {retention < props.retentionDays ? (
            <p className="rounded border border-red-900 bg-red-950/40 p-2 text-red-200">
              Lowering retention is destructive and irreversible. Bodies older than {retention} days
              are deleted on the next nightly sweep, and raising the value later does not bring them
              back.
            </p>
          ) : retention > props.retentionDays ? (
            <p className="text-neutral-500">
              Raising retention applies forward only. Bodies already purged are gone.
            </p>
          ) : null}
          {confirmingRetention ? (
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="danger"
                disabled={pending}
                onClick={() => {
                  run('Retention', () =>
                    updateRetention({ mailboxId: props.mailboxId, days: retention }),
                  );
                  setConfirmingRetention(false);
                }}
              >
                Confirm {retention} days
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirmingRetention(false)}>
                Cancel
              </Button>
            </div>
          ) : (
            <Button
              size="sm"
              variant="outline"
              disabled={pending || retention === props.retentionDays}
              onClick={() => setConfirmingRetention(true)}
            >
              Apply
            </Button>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Disconnect and erase</CardTitle>
          <CardDescription>
            Revokes the Graph subscription and the refresh token, then deletes every row for this
            mailbox. This cannot be undone.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {confirmingDisconnect ? (
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="danger"
                disabled={pending}
                onClick={() =>
                  run('Disconnect', () => disconnectMailbox({ mailboxId: props.mailboxId }))
                }
              >
                Yes, erase everything
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirmingDisconnect(false)}>
                Cancel
              </Button>
            </div>
          ) : (
            <Button size="sm" variant="danger" onClick={() => setConfirmingDisconnect(true)}>
              Disconnect and erase
            </Button>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
