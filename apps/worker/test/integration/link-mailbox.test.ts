/**
 * The onboarding seam: a signed-in user has an account row and nothing else,
 * and link-mailbox must turn that into a mailbox row plus a queued bootstrap.
 *
 * This was the gap that made the platform unusable on first run — every screen
 * demanded a mailbox no code path created — so the test drives the real task
 * handler against a real database, with only Graph out of the picture (the
 * fabricated idToken carries the claims, so the task never needs to call it).
 */
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { decodeIdTokenClaims } from '../../src/tasks/link-mailbox.ts';

const ADMIN_URL = process.env['INTEGRATION_DATABASE_URL'];
const AUTH_URL = process.env['INTEGRATION_DATABASE_URL_AUTH'];
const suite = ADMIN_URL ? describe : describe.skip;

const USER = 'link-test-user';

/** An unsigned JWT with exactly the claims Entra puts in a real idToken. */
function fabricateIdToken(claims: Record<string, unknown>): string {
  const b64 = (o: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64(claims)}.`;
}

describe('decodeIdTokenClaims', () => {
  it('reads the identity claims out of an Entra idToken', () => {
    const claims = decodeIdTokenClaims(
      fabricateIdToken({
        oid: 'ms-user-42',
        tid: 'tenant-42',
        preferred_username: 'jane@acme.co.uk',
        name: 'Jane Smith',
        aud: 'ignored',
      }),
    );
    expect(claims).toMatchObject({
      oid: 'ms-user-42',
      tid: 'tenant-42',
      preferred_username: 'jane@acme.co.uk',
      name: 'Jane Smith',
    });
  });

  it('returns null rather than throwing on garbage', () => {
    expect(decodeIdTokenClaims('not-a-jwt')).toBeNull();
    expect(decodeIdTokenClaims('a.%%%%.b')).toBeNull();
  });

  it('returns null when the token lacks an oid, forcing the /me fallback', () => {
    expect(decodeIdTokenClaims(fabricateIdToken({ tid: 't', name: 'x' }))).toBeNull();
  });
});

suite('link-mailbox against a real database', () => {
  let sql: postgres.Sql;

  beforeAll(async () => {
    sql = postgres(ADMIN_URL ?? '', { max: 3, onnotice: () => {} });
  });

  beforeEach(async () => {
    await sql`delete from "user" where id = ${USER}`;
    await sql`
      insert into "user" (id, name, email, "emailVerified")
      values (${USER}, 'Link Test', ${`${USER}@example.com`}, true)`;
    await sql`
      insert into "account" ("id", "accountId", "providerId", "userId", "idToken")
      values (${'acc-' + USER}, 'ms-link-42', 'microsoft', ${USER},
              ${fabricateIdToken({
                oid: 'ms-link-42',
                tid: 'tenant-link',
                preferred_username: 'link@example.com',
                name: 'Link Test',
              })})`;
    await sql`delete from graphile_worker._private_jobs where key like 'bootstrap:%'`;
  });

  afterAll(async () => {
    await sql`delete from "user" where id = ${USER}`;
    await sql.end();
  });

  /** Runs the real task handler with a helpers stub that enqueues for real. */
  async function runTask(): Promise<void> {
    const { default: task } = await import('../../src/tasks/link-mailbox.ts');
    const helpers = {
      addJob: (name: string, payload: unknown, spec: Record<string, unknown> = {}) =>
        sql`
          select graphile_worker.add_job(
            ${name},
            payload => ${sql.json(payload as never)}::json,
            job_key => ${(spec['jobKey'] as string) ?? null},
            job_key_mode => 'preserve_run_at',
            max_attempts => ${(spec['maxAttempts'] as number) ?? null})`,
      logger: { error: () => undefined },
    };
    await (task as (payload: unknown, helpers: unknown) => Promise<void>)(
      { user_id: USER, correlation_id: 'test-link-1' },
      helpers,
    );
  }

  it('creates the mailbox row from the idToken claims and enqueues bootstrap', async () => {
    await runTask();

    const [mailbox] = await sql<
      { ms_user_id: string; tenant_id: string; upn: string; automation_mode: string }[]
    >`select ms_user_id, tenant_id, upn, automation_mode from mailbox where user_id = ${USER}`;
    expect(mailbox).toMatchObject({
      ms_user_id: 'ms-link-42',
      tenant_id: 'tenant-link',
      upn: 'link@example.com',
      // New mailboxes start in shadow: trust is earned per mailbox.
      automation_mode: 'shadow',
    });

    const jobs = await sql<{ task_identifier: string }[]>`
      select task_identifier from graphile_worker.jobs where key like 'bootstrap:%'`;
    expect(jobs.map((j) => j.task_identifier)).toEqual(['bootstrap-mailbox']);
  });

  it('is idempotent: a second link converges on the same row and job', async () => {
    await runTask();
    await runTask();

    const mailboxes = await sql`select id from mailbox where user_id = ${USER}`;
    expect(mailboxes).toHaveLength(1);
    const jobs = await sql`select id from graphile_worker.jobs where key like 'bootstrap:%'`;
    expect(jobs).toHaveLength(1);
  });

  it('reconnects a mailbox the user had disconnected', async () => {
    await runTask();
    await sql`update mailbox set connection_status = 'disconnected' where user_id = ${USER}`;
    await runTask();
    const [row] = await sql<{ connection_status: string }[]>`
      select connection_status from mailbox where user_id = ${USER}`;
    expect(row?.connection_status).toBe('connected');
  });

  it('app_auth can read the account row the task depends on', async () => {
    // Guards the migration-0013 policy this whole flow sits on.
    if (!AUTH_URL) return;
    const authSql = postgres(AUTH_URL, { max: 1, onnotice: () => {} });
    const rows = await authSql`
      select "idToken" from "account" where "userId" = ${USER}`;
    await authSql.end();
    expect(rows).toHaveLength(1);
  });
});
