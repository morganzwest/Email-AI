/**
 * Stage 2, manifest section 8.4. Vector retrieval against folder centroids and
 * nearest historical messages.
 *
 * If the top folder leads the second clearly enough, the cascade terminates
 * here and no model is called at all.
 */
import {
  HNSW_EF_SEARCH,
  VECTOR_FOLDER_CANDIDATES,
  VECTOR_MESSAGE_NEIGHBOURS,
  VECTOR_SHORTCUT_ABS,
  VECTOR_SHORTCUT_MARGIN,
} from '@mailtriage/contracts';
import type { Db } from '../db/index.ts';
import { toVectorLiteral } from '../llm/embeddings.ts';
import { vectorShortcutConfidence } from './confidence.ts';

export interface FolderCandidate {
  readonly id: string;
  readonly path: string;
  readonly purpose: string | null;
  readonly inclusionSignals: string[];
  readonly exclusionSignals: string[];
  readonly score: number;
}

export interface NeighbourMessage {
  readonly id: string;
  readonly subject: string | null;
  readonly fromAddress: string | null;
  readonly folderPath: string | null;
  readonly categories: string[];
  readonly score: number;
}

export interface RetrievalResult {
  readonly candidates: FolderCandidate[];
  readonly neighbours: NeighbourMessage[];
  readonly topScore: number;
  readonly margin: number;
  /** Set when stage 2 is confident enough to terminate the cascade. */
  readonly shortcut: { folderId: string; confidence: number } | null;
}

interface FolderRow {
  id: string;
  path: string;
  purpose: string | null;
  inclusion_signals: unknown;
  exclusion_signals: unknown;
  score: string;
}

interface NeighbourRow {
  id: string;
  subject: string | null;
  from_address: string | null;
  folder_path_at_ingest: string | null;
  categories: string[] | null;
  score: string;
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string');
}

export async function retrieve(
  db: Db,
  input: {
    mailboxId: string;
    messageId: string;
    conversationId: string | null;
    embedding: readonly number[];
  },
): Promise<RetrievalResult> {
  const vector = toVectorLiteral(input.embedding);
  await db`set local hnsw.ef_search = ${HNSW_EF_SEARCH}`.catch(() => undefined);

  const folders = await db<FolderRow[]>`
    select f.id, f.path, f.purpose, f.inclusion_signals, f.exclusion_signals,
           1 - (f.centroid <=> ${vector}::halfvec) as score
      from mail_folder f
     where f.mailbox_id = ${input.mailboxId}::uuid
       and f.is_routing_target and not f.is_frozen
       and f.centroid is not null
     order by f.centroid <=> ${vector}::halfvec
     limit ${VECTOR_FOLDER_CANDIDATES}`;

  const neighbours = await db<NeighbourRow[]>`
    select m.id, m.subject, m.from_address, m.folder_path_at_ingest, m.categories,
           1 - (e.embedding <=> ${vector}::halfvec) as score
      from message_embedding e
      join message m on m.mailbox_id = e.mailbox_id and m.id = e.message_id
     where e.mailbox_id = ${input.mailboxId}::uuid
       and m.id <> ${input.messageId}::uuid
       and (m.conversation_id is distinct from ${input.conversationId})
       and m.folder_id is not null
     order by e.embedding <=> ${vector}::halfvec
     limit ${VECTOR_MESSAGE_NEIGHBOURS}`;

  const candidates: FolderCandidate[] = folders.map((f) => ({
    id: f.id,
    path: f.path,
    purpose: f.purpose,
    inclusionSignals: toStringArray(f.inclusion_signals),
    exclusionSignals: toStringArray(f.exclusion_signals),
    score: Number(f.score),
  }));

  const top = candidates[0];
  const second = candidates[1];
  const topScore = top?.score ?? 0;
  const margin = topScore - (second?.score ?? 0);

  const shortcut =
    top && topScore >= VECTOR_SHORTCUT_ABS && margin >= VECTOR_SHORTCUT_MARGIN
      ? { folderId: top.id, confidence: vectorShortcutConfidence(topScore) }
      : null;

  return {
    candidates,
    neighbours: neighbours.map((n) => ({
      id: n.id,
      subject: n.subject,
      fromAddress: n.from_address,
      folderPath: n.folder_path_at_ingest,
      categories: n.categories ?? [],
      score: Number(n.score),
    })),
    topScore,
    margin,
    shortcut,
  };
}
