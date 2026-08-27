/**
 * Manifest section 9.2 and architecture spec 6. One folder's profile.
 *
 * Profile deep, ingest shallow: the sampling window is 180 days even though
 * ingestion only keeps 7, because you cannot characterise a taxonomy from a
 * week of mail.
 */
import {
  FOLDER_SAMPLE_SIZE,
  PROFILE_WINDOW_DAYS,
  type TaskPayload,
} from '@mailtriage/contracts';
import { sql } from '../db/index.ts';
import { env } from '../env.ts';
import { llm } from '../llm/client.ts';
import { centroid, cosine, embed, toVectorLiteral } from '../llm/embeddings.ts';
import { profilerPrompt, type ProfilerCorrection, type ProfilerSampleMessage } from '../llm/prompts/profiler.v1.ts';
import { defineTask, type TaskContext } from './task-kit.ts';

const RECENT_SAMPLE = 10;
const RANDOM_SAMPLE = 10;
const OUTLIER_SAMPLE = 5;
const EXCERPT_CHARS = 300;

interface SampleRow {
  id: string;
  subject: string | null;
  from_address: string | null;
  body_text: string | null;
  embedding: string | null;
}

function parseVector(literal: string | null): number[] | null {
  if (!literal) return null;
  return literal
    .replace(/^\[|\]$/g, '')
    .split(',')
    .map(Number);
}

/**
 * Stratified: the 10 most recent, 10 drawn at random across the window, and the
 * 5 furthest from the folder's own centre. The outliers reveal the folder's
 * true boundaries better than its centre does.
 */
export function stratify(rows: readonly SampleRow[]): SampleRow[] {
  const recent = rows.slice(0, RECENT_SAMPLE);
  const chosen = new Set(recent.map((r) => r.id));

  const remainder = rows.filter((r) => !chosen.has(r.id));
  const step = Math.max(1, Math.floor(remainder.length / RANDOM_SAMPLE));
  const spread: SampleRow[] = [];
  for (let i = 0; i < remainder.length && spread.length < RANDOM_SAMPLE; i += step) {
    const row = remainder[i];
    if (row) {
      spread.push(row);
      chosen.add(row.id);
    }
  }

  const withVectors = rows
    .map((r) => ({ row: r, vector: parseVector(r.embedding) }))
    .filter((r): r is { row: SampleRow; vector: number[] } => r.vector !== null);
  const centre = centroid(withVectors.map((r) => r.vector));
  const outliers = centre
    ? withVectors
        .filter((r) => !chosen.has(r.row.id))
        .map((r) => ({ row: r.row, distance: 1 - cosine(r.vector, centre) }))
        .sort((a, b) => b.distance - a.distance)
        .slice(0, OUTLIER_SAMPLE)
        .map((r) => r.row)
    : [];

  return [...recent, ...spread, ...outliers].slice(0, FOLDER_SAMPLE_SIZE);
}

async function run(payload: TaskPayload<'profile-folder'>, ctx: TaskContext): Promise<void> {
  const [folder] = await sql<
    { id: string; path: string; parent_graph_id: string | null; profile_version: number; well_known_name: string | null }[]
  >`
    select id, path, parent_graph_id, profile_version, well_known_name
      from mail_folder
     where id = ${payload.folder_id}::uuid and mailbox_id = ${payload.mailbox_id}::uuid`;
  if (!folder) return;

  const rows = await sql<SampleRow[]>`
    select m.id, m.subject, m.from_address, m.body_text, e.embedding::text as embedding
      from message m
      left join message_embedding e on e.mailbox_id = m.mailbox_id and e.message_id = m.id
     where m.mailbox_id = ${payload.mailbox_id}::uuid
       and m.folder_id = ${payload.folder_id}::uuid
       and m.received_at > now() - make_interval(days => ${PROFILE_WINDOW_DAYS})
     order by m.received_at desc
     limit 500`;

  const sample = stratify(rows);

  const parentPath =
    folder.parent_graph_id === null
      ? null
      : (
          await sql<{ path: string }[]>`
            select path from mail_folder
             where mailbox_id = ${payload.mailbox_id}::uuid and graph_id = ${folder.parent_graph_id}`
        )[0]?.path ?? null;

  const siblings = await sql<{ path: string }[]>`
    select path from mail_folder
     where mailbox_id = ${payload.mailbox_id}::uuid
       and parent_graph_id is not distinct from ${folder.parent_graph_id}
       and id <> ${payload.folder_id}::uuid
     order by path limit 20`;

  const corrections = await loadCorrections(payload.mailbox_id, payload.folder_id);

  const modelSample: ProfilerSampleMessage[] = sample.map((s) => ({
    fromAddress: s.from_address,
    subject: s.subject,
    excerpt: (s.body_text ?? '').slice(0, EXCERPT_CHARS),
  }));

  const input = {
    folderPath: folder.path,
    parentPath,
    siblingPaths: siblings.map((s) => s.path),
    sample: modelSample,
    corrections,
  };

  const { value: profile } = await llm.call({
    purpose: 'profile',
    model: env.MODEL_PROFILE,
    promptVersion: profilerPrompt.version,
    system: profilerPrompt.system(input),
    user: profilerPrompt.buildUser(input),
    tool: profilerPrompt.tool,
    schema: profilerPrompt.schema,
    maxTokens: profilerPrompt.maxTokens,
    temperature: profilerPrompt.temperature,
    mailboxId: payload.mailbox_id,
    correlationId: payload.correlation_id,
  });

  // Never route into a folder the system does not understand, and never
  // override a purpose the user has edited by hand.
  const vectors = sample
    .map((s) => parseVector(s.embedding))
    .filter((v): v is number[] => v !== null);
  const centre = centroid(vectors);
  const [purposeEmbedding] = await embed([profile.purpose], 'document');

  await sql`
    update mail_folder
       set purpose = case when purpose_source = 'user' then purpose else ${profile.purpose} end,
           purpose_source = case when purpose_source = 'user' then 'user' else 'model' end,
           inclusion_signals = ${sql.json(profile.inclusion_signals)},
           exclusion_signals = ${sql.json(profile.exclusion_signals)},
           typical_senders = ${sql.json(profile.typical_senders)},
           expected_weekly_volume = ${profile.expected_weekly_volume},
           profile_confidence = ${profile.confidence},
           is_routing_target = ${profile.is_routing_target} and is_routing_target,
           centroid = ${centre ? toVectorLiteral(centre) : null}::halfvec,
           profile_embedding = ${purposeEmbedding ? toVectorLiteral(purposeEmbedding.vector) : null}::halfvec,
           profile_version = profile_version + 1,
           profiled_at = now()
     where id = ${payload.folder_id}::uuid`;

  await sql`
    update feedback_event set applied_at = now()
     where mailbox_id = ${payload.mailbox_id}::uuid and kind = 'folder_correction'
       and applied_at is null
       and (system_value->>'folder_id' = ${payload.folder_id}
            or user_value->>'folder_id' = ${payload.folder_id})`;

  ctx.log.info(
    {
      folder_path: folder.path,
      sample_size: sample.length,
      confidence: profile.confidence,
      routing_target: profile.is_routing_target,
    },
    'folder profiled',
  );
}

async function loadCorrections(
  mailboxId: string,
  folderId: string,
): Promise<ProfilerCorrection[]> {
  const rows = await sql<
    {
      system_value: Record<string, unknown> | null;
      user_value: Record<string, unknown> | null;
      subject: string | null;
      from_address: string | null;
    }[]
  >`
    select f.system_value, f.user_value, m.subject, m.from_address
      from feedback_event f
      left join message m on m.mailbox_id = f.mailbox_id and m.id = f.message_id
     where f.mailbox_id = ${mailboxId}::uuid and f.kind = 'folder_correction'
       and f.applied_at is null
       and (f.system_value->>'folder_id' = ${folderId} or f.user_value->>'folder_id' = ${folderId})
     order by f.created_at desc limit 20`;

  return rows.map((r) => ({
    direction: r.user_value?.['folder_id'] === folderId ? 'moved_in' : 'moved_out',
    fromAddress: r.from_address,
    subject: r.subject,
    systemReasoning:
      typeof r.system_value?.['reasoning'] === 'string' ? (r.system_value['reasoning'] as string) : null,
  }));
}

export default defineTask('profile-folder', run);
