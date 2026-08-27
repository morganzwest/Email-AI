/** Manifest section 4.1. The only module permitted to read process.env. */
import { z } from 'zod';

export const SharedEnv = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  APP_URL: z.string().url(),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error']).default('info'),
  SENTRY_DSN: z.string().url().optional(),
});

export const WebEnv = SharedEnv.extend({
  DATABASE_URL_WEB: z.string().url(),
  // Better Auth's own pool, role app_auth: grants on the four auth tables and
  // nothing else (migration 0013). Never point this at app_web or a superuser.
  DATABASE_URL_AUTH: z.string().url(),
  BETTER_AUTH_SECRET: z.string().min(32),
  BETTER_AUTH_URL: z.string().url(),
  MS_CLIENT_ID: z.string().uuid(),
  MS_CLIENT_SECRET: z.string().min(1),
  TOKEN_ENCRYPTION_KEY: z.string().length(64),
});

export const WorkerEnv = SharedEnv.extend({
  DATABASE_URL_WORKER: z.string().url(),
  MS_CLIENT_ID: z.string().uuid(),
  MS_CLIENT_SECRET: z.string().min(1),
  TOKEN_ENCRYPTION_KEY: z.string().length(64),
  WEBHOOK_PUBLIC_URL: z.string().url(),
  ANTHROPIC_API_KEY: z.string().startsWith('sk-ant-'),
  VOYAGE_API_KEY: z.string().min(1),
  MODEL_CLASSIFY: z.string().default('claude-haiku-4-5-20251001'),
  MODEL_ESCALATE: z.string().default('claude-sonnet-5'),
  MODEL_DRAFT: z.string().default('claude-sonnet-5'),
  MODEL_DRAFT_HIGH_STAKES: z.string().default('claude-opus-5'),
  MODEL_PROFILE: z.string().default('claude-sonnet-5'),
  EMBEDDING_MODEL: z.string().default('voyage-3-large'),
  DAILY_TOKEN_BUDGET_PER_MAILBOX: z.coerce.number().int().default(2_000_000),
  MAX_CONCURRENT_GRAPH_PER_MAILBOX: z.coerce.number().int().default(2),
  PORT: z.coerce.number().int().default(8080),
  WORKER_CONCURRENCY: z.coerce.number().int().default(8),
});

export type WebEnv = z.infer<typeof WebEnv>;
export type WorkerEnv = z.infer<typeof WorkerEnv>;

/**
 * Parse a schema against a raw environment, crashing loudly on failure.
 * Both apps call this once at module load and never touch process.env again.
 */
export function parseEnv<T extends z.ZodTypeAny>(
  schema: T,
  raw: Record<string, string | undefined>,
): z.infer<T> {
  const result = schema.safeParse(raw);
  if (!result.success) {
    const detail = result.error.issues
      .map((i) => `  ${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('\n');
    throw new Error(`Invalid environment:\n${detail}`);
  }
  return result.data;
}
