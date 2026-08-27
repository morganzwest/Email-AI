/**
 * The worker's service-role Postgres client. app_worker bypasses RLS (manifest
 * 5.9), so every query in this app must scope by mailbox_id explicitly.
 */
import postgres from 'postgres';
import { env } from '../env.ts';

export const sql = postgres(env.DATABASE_URL_WORKER, {
  max: 20,
  idle_timeout: 30,
  connect_timeout: 10,
  // halfvec and citext arrive as strings; parse deliberately at each call site.
  transform: { undefined: null },
  onnotice: () => {},
});

export type Sql = typeof sql;
/** A transaction handle, which is the same surface as the pool for our queries. */
export type Tx = postgres.TransactionSql<Record<string, never>>;
/** Either a pool or a transaction; every query function accepts this. */
export type Db = Sql | Tx;
