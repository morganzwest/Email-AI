'use client';
import { useState, useTransition } from 'react';
import {
  RecipientClass,
  type RoleArchetype,
  type StyleCard,
  type StyleOverrides,
} from '@mailtriage/contracts';
import { overrideStyleField, rebuildStyle, setIndustry, setRoleArchetype } from '@/actions/voice';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';

const ROLES: RoleArchetype[] = ['individual_contributor', 'manager', 'director', 'executive'];
const CLASSES = RecipientClass.options;

export function VoiceEditor(props: {
  mailboxId: string;
  roleArchetype: RoleArchetype;
  industry: string | null;
  version: number | null;
  corpusSize: number;
  card: StyleCard | null;
  overrides: StyleOverrides;
}) {
  const [industry, setIndustryValue] = useState(props.industry ?? '');
  const [status, setStatus] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const run = (label: string, fn: () => Promise<{ ok: boolean; error?: string }>) => {
    startTransition(async () => {
      const result = await fn();
      setStatus(result.ok ? `${label} saved` : `${label} failed: ${result.error}`);
    });
  };

  return (
    <div className="grid max-w-4xl gap-4">
      {status ? <p className="text-xs text-neutral-400">{status}</p> : null}

      <Card>
        <CardHeader>
          <CardTitle>Observed voice</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-xs text-neutral-300">
          {props.card ? (
            <>
              <p>{props.card.voice_summary}</p>
              <div className="flex flex-wrap gap-1">
                <Badge variant="muted">version {props.version}</Badge>
                <Badge variant="muted">{props.corpusSize} messages measured</Badge>
              </div>
              {props.card.characteristic_phrases.length > 0 ? (
                <p className="text-neutral-400">
                  Phrases you actually use: {props.card.characteristic_phrases.join(', ')}
                </p>
              ) : null}
              {props.card.avoided_patterns.length > 0 ? (
                <p className="text-neutral-400">
                  Things you never do: {props.card.avoided_patterns.join(', ')}
                </p>
              ) : null}
            </>
          ) : (
            <p className="text-neutral-500">No style profile yet. Rebuild once mail has synced.</p>
          )}
          <Button
            size="sm"
            variant="outline"
            disabled={pending}
            onClick={() => run('Rebuild', () => rebuildStyle({ mailboxId: props.mailboxId }))}
          >
            Rebuild from sent mail
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Role and industry</CardTitle>
        </CardHeader>
        <CardContent className="flex flex-wrap items-end gap-3 text-xs">
          <label className="space-y-1">
            <span className="block text-neutral-400">Role archetype</span>
            <select
              className="h-8 rounded border border-neutral-700 bg-neutral-900 px-2 text-neutral-200"
              defaultValue={props.roleArchetype}
              disabled={pending}
              onChange={(event) =>
                run('Role', () =>
                  setRoleArchetype({
                    mailboxId: props.mailboxId,
                    role: event.target.value as RoleArchetype,
                  }),
                )
              }
            >
              {ROLES.map((role) => (
                <option key={role} value={role}>
                  {role.replaceAll('_', ' ')}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1">
            <span className="block text-neutral-400">Industry</span>
            <input
              className="h-8 rounded border border-neutral-700 bg-neutral-900 px-2 text-neutral-200"
              value={industry}
              disabled={pending}
              onChange={(event) => setIndustryValue(event.target.value)}
            />
          </label>
          <Button
            size="sm"
            variant="outline"
            disabled={pending}
            onClick={() =>
              run('Industry', () =>
                setIndustry({
                  mailboxId: props.mailboxId,
                  industry: industry.trim() === '' ? null : industry.trim(),
                }),
              )
            }
          >
            Save industry
          </Button>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Per recipient class</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {CLASSES.map((cls) => {
            const base = props.card?.per_recipient_class[cls];
            const override = props.overrides.per_recipient_class?.[cls];
            return (
              <ClassRow
                key={cls}
                cls={cls}
                greeting={override?.greeting ?? base?.greeting ?? ''}
                signoff={override?.signoff ?? base?.signoff ?? ''}
                targetWords={override?.target_words ?? base?.target_words ?? 0}
                overridden={override !== undefined}
                disabled={pending}
                onSave={(entry) =>
                  run('Override', () =>
                    overrideStyleField({
                      mailboxId: props.mailboxId,
                      overrides: { per_recipient_class: { [cls]: entry } },
                    }),
                  )
                }
              />
            );
          })}
        </CardContent>
      </Card>
    </div>
  );
}

function ClassRow(props: {
  cls: string;
  greeting: string;
  signoff: string;
  targetWords: number;
  overridden: boolean;
  disabled: boolean;
  onSave: (entry: { greeting: string; signoff: string; target_words: number }) => void;
}) {
  const [greeting, setGreeting] = useState(props.greeting);
  const [signoff, setSignoff] = useState(props.signoff);
  const [words, setWords] = useState(String(props.targetWords || 80));

  return (
    <div className="flex flex-wrap items-end gap-2 rounded border border-neutral-800 p-2 text-xs">
      <span className="w-36 text-neutral-300">{props.cls.replaceAll('_', ' ')}</span>
      <label className="space-y-1">
        <span className="block text-neutral-500">Greeting</span>
        <input
          className="h-7 w-40 rounded border border-neutral-700 bg-neutral-900 px-2 text-neutral-200"
          value={greeting}
          onChange={(e) => setGreeting(e.target.value)}
        />
      </label>
      <label className="space-y-1">
        <span className="block text-neutral-500">Sign-off</span>
        <input
          className="h-7 w-36 rounded border border-neutral-700 bg-neutral-900 px-2 text-neutral-200"
          value={signoff}
          onChange={(e) => setSignoff(e.target.value)}
        />
      </label>
      <label className="space-y-1">
        <span className="block text-neutral-500">Target words</span>
        <input
          className="h-7 w-20 rounded border border-neutral-700 bg-neutral-900 px-2 text-neutral-200"
          type="number"
          min={5}
          max={1000}
          value={words}
          onChange={(e) => setWords(e.target.value)}
        />
      </label>
      <Button
        size="sm"
        variant="outline"
        disabled={props.disabled}
        onClick={() =>
          props.onSave({
            greeting,
            signoff,
            target_words: Math.max(5, Math.min(1000, Number(words) || 80)),
          })
        }
      >
        Override
      </Button>
      {props.overridden ? <Badge variant="accent">overridden</Badge> : null}
    </div>
  );
}
