/**
 * Manifest task 1.3 and 13.1. RLS policies asserted from both roles.
 *
 * These are the tests that decide whether a leaked connection string is an
 * incident or a breach, so they assert the negative cases explicitly: app_web
 * must not see another user's mail, and must not see the call logs at all.
 *
 * Skipped unless INTEGRATION_DATABASE_URL points at a database the migrations
 * have been applied to.
 */
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ADMIN_URL = process.env['INTEGRATION_DATABASE_URL'];
const WEB_URL = process.env['INTEGRATION_DATABASE_URL_WEB'];
const suite = ADMIN_URL && WEB_URL ? describe : describe.skip;

const USER_A = 'user-a';
const USER_B = 'user-b';

suite('row level security', () => {
  let admin: postgres.Sql;
  let web: postgres.Sql;
  let mailboxA = '';
  let mailboxB = '';

  beforeAll(async () => {
    admin = postgres(ADMIN_URL ?? '', { max: 2, onnotice: () => {} });
    web = postgres(WEB_URL ?? '', { max: 2, onnotice: () => {} });

    await admin`delete from "user" where id in (${USER_A}, ${USER_B})`;
    for (const id of [USER_A, USER_B]) {
      await admin`
        insert into "user" (id, name, email, "emailVerified")
        values (${id}, ${id}, ${`${id}@example.com`}, true)`;
    }

    const [a] = await admin<{ id: string }[]>`
      insert into mailbox (user_id, ms_user_id, upn, tenant_id)
      values (${USER_A}, ${'ms-' + USER_A}, ${'a@example.com'}, 'tenant-a') returning id`;
    const [b] = await admin<{ id: string }[]>`
      insert into mailbox (user_id, ms_user_id, upn, tenant_id)
      values (${USER_B}, ${'ms-' + USER_B}, ${'b@example.com'}, 'tenant-b') returning id`;
    mailboxA = a?.id ?? '';
    mailboxB = b?.id ?? '';

    for (const [mailbox, marker] of [
      [mailboxA, 'a'],
      [mailboxB, 'b'],
    ] as const) {
      await admin`
        insert into mail_folder (mailbox_id, graph_id, display_name, path)
        values (${mailbox}, ${'graph-' + marker}, ${'Inbox'}, ${'/Inbox'})`;
      await admin`
        insert into message (mailbox_id, graph_id, internet_message_id, direction, subject)
        values (${mailbox}, ${'gm-' + marker}, ${'<' + marker + '@example.com>'}, 'inbound',
                ${'subject ' + marker})`;
      await admin`
        insert into graph_call_log (mailbox_id, method, path, status)
        values (${mailbox}, 'GET', '/me/messages/{id}', 200)`;
    }
  });

  afterAll(async () => {
    await admin`delete from "user" where id in (${USER_A}, ${USER_B})`;
    await admin.end();
    await web.end();
  });

  async function asUser<T>(userId: string, fn: (tx: postgres.Sql) => Promise<T>): Promise<T> {
    return web.begin(async (tx) => {
      await tx`select set_config('app.user_id', ${userId}, true)`;
      return fn(tx as unknown as postgres.Sql);
    }) as Promise<T>;
  }

  it('shows a user only their own mailbox', async () => {
    const rows = await asUser(USER_A, (tx) => tx<{ id: string }[]>`select id from mailbox`);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(mailboxA);
  });

  it("hides another user's messages entirely", async () => {
    const rows = await asUser(
      USER_A,
      (tx) => tx<{ subject: string }[]>`select subject from message`,
    );
    expect(rows.map((r) => r.subject)).toEqual(['subject a']);
  });

  it("hides another user's messages even when asked for them by id", async () => {
    const rows = await asUser(
      USER_A,
      (tx) => tx<{ subject: string }[]>`select subject from message where mailbox_id = ${mailboxB}`,
    );
    expect(rows).toHaveLength(0);
  });

  it('returns nothing at all when no identity is bound', async () => {
    const rows = await web<{ id: string }[]>`select id from mailbox`;
    expect(rows).toHaveLength(0);
  });

  it('refuses app_web access to graph_call_log outright', async () => {
    await expect(
      asUser(USER_A, (tx) => tx`select * from graph_call_log`),
    ).rejects.toThrow(/permission denied/i);
  });

  it('refuses app_web access to llm_call_log outright', async () => {
    await expect(
      asUser(USER_A, (tx) => tx`select * from llm_call_log`),
    ).rejects.toThrow(/permission denied/i);
  });

  it('refuses app_web access to the account table, where the tokens live', async () => {
    await expect(asUser(USER_A, (tx) => tx`select * from "account"`)).rejects.toThrow();
  });

  it('lets a user update their own mailbox settings', async () => {
    const rows = await asUser(
      USER_A,
      (tx) => tx<{ id: string }[]>`
        update mailbox set filing_mode = 'immediate' where id = ${mailboxA} returning id`,
    );
    expect(rows).toHaveLength(1);
  });

  it("silently affects no rows when updating another user's mailbox", async () => {
    const rows = await asUser(
      USER_A,
      (tx) => tx<{ id: string }[]>`
        update mailbox set filing_mode = 'immediate' where id = ${mailboxB} returning id`,
    );
    expect(rows).toHaveLength(0);
  });

  it('does not let the web role insert a folder', async () => {
    await expect(
      asUser(
        USER_A,
        (tx) => tx`
          insert into mail_folder (mailbox_id, graph_id, display_name, path)
          values (${mailboxA}, 'sneaky', 'Sneaky', '/Sneaky')`,
      ),
    ).rejects.toThrow();
  });

  it('does let the web role insert a context note for its own mailbox', async () => {
    const rows = await asUser(
      USER_A,
      (tx) => tx<{ id: string }[]>`
        insert into context_note (mailbox_id, title, body)
        values (${mailboxA}, 'Note', 'Body') returning id`,
    );
    expect(rows).toHaveLength(1);
  });

  it('does not let the web role insert a context note into another mailbox', async () => {
    await expect(
      asUser(
        USER_A,
        (tx) => tx`
          insert into context_note (mailbox_id, title, body)
          values (${mailboxB}, 'Note', 'Body')`,
      ),
    ).rejects.toThrow();
  });

  it('does not leak the identity from one transaction to the next', async () => {
    await asUser(USER_B, (tx) => tx`select 1`);
    const rows = await web<{ id: string }[]>`select id from mailbox`;
    expect(rows).toHaveLength(0);
  });
});
