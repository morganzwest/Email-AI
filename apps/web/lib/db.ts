/**
 * Manifest 12.1. Every read and every Server Action goes through withUser.
 * There is no other path to the database from the web app.
 *
 * The connection runs as app_web, which cannot bypass RLS. set_config(..., true)
 * is transaction-local, so a leaked connection cannot carry the identity into
 * the next request.
 */
import 'server-only';
import postgres from 'postgres';
import { env } from '../env.ts';
import { requireSession } from './session.ts';

const sql = postgres(env.DATABASE_URL_WEB, {
  max: 10,
  idle_timeout: 30,
  connect_timeout: 10,
  onnotice: () => {},
});

export type Sql = postgres.TransactionSql<Record<string, never>>;

export async function withUser<T>(fn: (tx: Sql) => Promise<T>): Promise<T> {
  const session = await requireSession();
  return sql.begin(async (tx) => {
    await tx`select set_config('app.user_id', ${session.user.id}, true)`;
    return fn(tx as Sql);
  }) as Promise<T>;
}

/**
 * The raw client, for the SSE bridge only: LISTEN needs a dedicated connection
 * outside the pool and outside a transaction, and it carries no user identity
 * because the channel name is already scoped to one mailbox.
 */
export function listenerConnection(): postgres.Sql {
  return postgres(env.DATABASE_URL_WEB, { max: 1, idle_timeout: 0, onnotice: () => {} });
}
