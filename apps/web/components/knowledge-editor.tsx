'use client';
import { useState, useTransition } from 'react';
import {
  deleteContextNote,
  deleteGlossaryTerm,
  upsertContextNote,
  upsertGlossaryTerm,
} from '@/actions/knowledge';
import { saveSignature } from '@/actions/voice';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';

export interface GlossaryRow {
  id: string;
  term: string;
  aliases: string[];
  expansion: string | null;
  definition: string | null;
  scope: string;
  never_include: boolean;
}

export interface ContextNoteRow {
  id: string;
  title: string;
  body: string;
  subject_type: string | null;
  never_include: boolean;
}

export function KnowledgeEditor(props: {
  mailboxId: string;
  glossary: GlossaryRow[];
  notes: ContextNoteRow[];
  signatureHtml: string | null;
}) {
  const [term, setTerm] = useState('');
  const [expansion, setExpansion] = useState('');
  const [definition, setDefinition] = useState('');
  const [noteTitle, setNoteTitle] = useState('');
  const [noteBody, setNoteBody] = useState('');
  const [signature, setSignature] = useState(props.signatureHtml ?? '');
  const [status, setStatus] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const run = (label: string, fn: () => Promise<{ ok: boolean; error?: string; detail?: string }>) => {
    startTransition(async () => {
      const result = await fn();
      setStatus(result.ok ? `${label} saved` : `${label} failed: ${result.detail ?? result.error}`);
    });
  };

  return (
    <div className="grid max-w-4xl gap-4">
      {status ? <p className="text-xs text-neutral-400">{status}</p> : null}

      <Card>
        <CardHeader>
          <CardTitle>Glossary</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex flex-wrap items-end gap-2 text-xs">
            <input
              className="h-7 w-32 rounded border border-neutral-700 bg-neutral-900 px-2 text-neutral-200"
              placeholder="Term"
              value={term}
              onChange={(e) => setTerm(e.target.value)}
            />
            <input
              className="h-7 w-48 rounded border border-neutral-700 bg-neutral-900 px-2 text-neutral-200"
              placeholder="Expansion"
              value={expansion}
              onChange={(e) => setExpansion(e.target.value)}
            />
            <input
              className="h-7 flex-1 rounded border border-neutral-700 bg-neutral-900 px-2 text-neutral-200"
              placeholder="Definition"
              value={definition}
              onChange={(e) => setDefinition(e.target.value)}
            />
            <Button
              size="sm"
              disabled={pending || term.trim() === ''}
              onClick={() => {
                run('Term', () =>
                  upsertGlossaryTerm({
                    mailboxId: props.mailboxId,
                    term: term.trim(),
                    aliases: [],
                    expansion: expansion.trim() === '' ? null : expansion.trim(),
                    definition: definition.trim() === '' ? null : definition.trim(),
                    scope: 'global',
                    neverInclude: false,
                  }),
                );
                setTerm('');
                setExpansion('');
                setDefinition('');
              }}
            >
              Add
            </Button>
          </div>
          <ul className="space-y-1 text-xs">
            {props.glossary.map((row) => (
              <li
                key={row.id}
                className="flex items-center gap-2 rounded border border-neutral-800 px-2 py-1"
              >
                <span className="font-mono text-neutral-200">{row.term}</span>
                <span className="text-neutral-500">{row.expansion ?? ''}</span>
                <span className="flex-1 truncate text-neutral-600">{row.definition ?? ''}</span>
                {row.never_include ? <Badge variant="warn">never include</Badge> : null}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={pending}
                  onClick={() =>
                    run('Delete term', () =>
                      deleteGlossaryTerm({ mailboxId: props.mailboxId, id: row.id }),
                    )
                  }
                >
                  Remove
                </Button>
              </li>
            ))}
            {props.glossary.length === 0 ? (
              <li className="text-neutral-600">No terms yet.</li>
            ) : null}
          </ul>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Context notes</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="space-y-2 text-xs">
            <input
              className="h-7 w-full rounded border border-neutral-700 bg-neutral-900 px-2 text-neutral-200"
              placeholder="Title, e.g. Acme delivery dispute"
              value={noteTitle}
              onChange={(e) => setNoteTitle(e.target.value)}
            />
            <textarea
              className="w-full rounded border border-neutral-700 bg-neutral-900 p-2 text-neutral-200"
              rows={3}
              placeholder="What the system should know about this person, project or standing position."
              value={noteBody}
              onChange={(e) => setNoteBody(e.target.value)}
            />
            <Button
              size="sm"
              disabled={pending || noteTitle.trim() === '' || noteBody.trim() === ''}
              onClick={() => {
                run('Note', () =>
                  upsertContextNote({
                    mailboxId: props.mailboxId,
                    title: noteTitle.trim(),
                    body: noteBody.trim(),
                    subjectType: null,
                    neverInclude: false,
                  }),
                );
                setNoteTitle('');
                setNoteBody('');
              }}
            >
              Add note
            </Button>
          </div>
          <ul className="space-y-1 text-xs">
            {props.notes.map((note) => (
              <li key={note.id} className="rounded border border-neutral-800 px-2 py-1">
                <div className="flex items-center gap-2">
                  <span className="text-neutral-200">{note.title}</span>
                  {note.never_include ? <Badge variant="warn">never include</Badge> : null}
                  <Button
                    size="sm"
                    variant="ghost"
                    className="ml-auto"
                    disabled={pending}
                    onClick={() =>
                      run('Delete note', () =>
                        deleteContextNote({ mailboxId: props.mailboxId, id: note.id }),
                      )
                    }
                  >
                    Remove
                  </Button>
                </div>
                <p className="text-neutral-500">{note.body}</p>
              </li>
            ))}
            {props.notes.length === 0 ? <li className="text-neutral-600">No notes yet.</li> : null}
          </ul>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Signature</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-xs">
          <textarea
            className="w-full rounded border border-neutral-700 bg-neutral-900 p-2 font-mono text-neutral-200"
            rows={6}
            placeholder="<p>Jane Smith<br>Operations Director</p>"
            value={signature}
            onChange={(e) => setSignature(e.target.value)}
          />
          <div className="rounded border border-neutral-800 bg-neutral-900 p-3">
            <p className="mb-1 text-neutral-500">Preview</p>
            {/* Sanitised again in the worker before it reaches a draft. */}
            <div
              className="text-neutral-300"
              dangerouslySetInnerHTML={{ __html: stripScripts(signature) }}
            />
          </div>
          <Button
            size="sm"
            disabled={pending}
            onClick={() =>
              run('Signature', () =>
                saveSignature({
                  mailboxId: props.mailboxId,
                  html: signature,
                  text: signature.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
                }),
              )
            }
          >
            Save signature
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}

/** Preview-only guard; the worker's allowlist sanitiser is the real control. */
function stripScripts(html: string): string {
  return html
    .replace(/<(script|style|iframe|object|embed)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript:/gi, '');
}
