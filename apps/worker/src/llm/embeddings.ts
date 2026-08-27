/**
 * Manifest section 9.6. Voyage voyage-3-large at 1024 dimensions.
 *
 * The embedding model is recorded on every stored vector. There is no
 * mixed-model mode: changing the model requires a full re-embed migration.
 */
import { z } from 'zod';
import {
  AppError,
  EMBED_BATCH_SIZE,
  EMBED_MAX_CHARS,
  EMBEDDING_DIMENSIONS,
} from '@mailtriage/contracts';
import { env } from '../env.ts';

const VOYAGE_URL = 'https://api.voyageai.com/v1/embeddings';

const VoyageResponseSchema = z.object({
  data: z.array(z.object({ index: z.number().int(), embedding: z.array(z.number()) })),
  model: z.string(),
  usage: z.object({ total_tokens: z.number().int() }).optional(),
});

export type EmbedInputType = 'document' | 'query';

export interface Embedding {
  readonly vector: number[];
  readonly model: string;
}

/** Truncates to the Voyage input ceiling; the normaliser has already capped bodies. */
export function embedInputFor(subject: string | null, bodyText: string | null): string {
  return `${subject ?? ''}\n\n${bodyText ?? ''}`.slice(0, EMBED_MAX_CHARS);
}

async function embedBatch(texts: string[], inputType: EmbedInputType): Promise<number[][]> {
  const res = await fetch(VOYAGE_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${env.VOYAGE_API_KEY}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      input: texts,
      model: env.EMBEDDING_MODEL,
      input_type: inputType,
      output_dimension: EMBEDDING_DIMENSIONS,
      output_dtype: 'float',
      truncation: true,
    }),
  });

  if (!res.ok) {
    throw new AppError(
      'VALIDATION_FAILED',
      `Voyage returned ${res.status}`,
      { status: res.status },
      res.status >= 500 || res.status === 429,
    );
  }

  const parsed = VoyageResponseSchema.safeParse(await res.json());
  if (!parsed.success) {
    throw new AppError('VALIDATION_FAILED', 'Voyage payload failed schema validation', {
      issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.code}`),
    });
  }

  const ordered = [...parsed.data.data].sort((a, b) => a.index - b.index);
  for (const row of ordered) {
    if (row.embedding.length !== EMBEDDING_DIMENSIONS) {
      throw new AppError('VALIDATION_FAILED', 'Voyage returned an unexpected dimensionality', {
        expected: EMBEDDING_DIMENSIONS,
        got: row.embedding.length,
      });
    }
  }
  return ordered.map((r) => r.embedding);
}

/** Embeds any number of texts, batching at the provider ceiling. */
export async function embed(texts: string[], inputType: EmbedInputType): Promise<Embedding[]> {
  const out: Embedding[] = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH_SIZE) {
    const slice = texts.slice(i, i + EMBED_BATCH_SIZE);
    const vectors = await embedBatch(slice, inputType);
    for (const vector of vectors) out.push({ vector, model: env.EMBEDDING_MODEL });
  }
  return out;
}

/** pgvector's text input format, which postgres.js passes through unchanged. */
export function toVectorLiteral(vector: readonly number[]): string {
  return `[${vector.join(',')}]`;
}

/** The mean of a set of vectors, L2-normalised. Used for folder centroids. */
export function centroid(vectors: readonly (readonly number[])[]): number[] | null {
  if (vectors.length === 0) return null;
  const dims = vectors[0]?.length ?? 0;
  const sum = new Array<number>(dims).fill(0);
  for (const v of vectors) {
    for (let i = 0; i < dims; i += 1) sum[i] = (sum[i] ?? 0) + (v[i] ?? 0);
  }
  const mean = sum.map((s) => s / vectors.length);
  const norm = Math.sqrt(mean.reduce((acc, x) => acc + x * x, 0));
  if (norm === 0) return mean;
  return mean.map((x) => x / norm);
}

/** Cosine similarity between two vectors, used when ranking in memory. */
export function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}
