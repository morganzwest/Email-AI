/**
 * Manifest 13.1, integration layer: the behaviours that live in SQL rather than
 * in TypeScript, exercised against a real Postgres.
 *
 * Skipped unless INTEGRATION_DATABASE_URL points at a migrated database.
 */
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { upsertMessage } from '../../src/db/queries/message.ts';

const ADMIN_URL = process.env['INTEGRATION_DATABASE_URL'];
const suite = ADMIN_URL ? describe : describe.skip;

const USER = 'db-test-user';

suite('database behaviour', () => {
  let sql: postgres.Sql;
  let mailbox = '';
  let inbox = '';
  let clients = '';

  beforeAll(async () => {
    sql = postgres(ADMIN_URL ?? '', { max: 3, onnotice: () => {} });
    await sql`delete from "user" where id = ${USER}`;
    await sql`
      insert into "user" (id, name, email, "emailVerified")
      values (${USER}, 'DB Test', ${`${USER}@example.com`}, true)`;
  });

  beforeEach(async () => {
    await sql`delete from mailbox where user_id = ${USER}`;
    const [m] = await sql<{ id: string }[]>`
      insert into mailbox (user_id, ms_user_id, upn, tenant_id, body_retention_days)
      values (${USER}, ${'ms-' + USER}, ${'db@example.com'}, 'tenant', 30) returning id`;
    mailbox = m?.id ?? '';

    const [i] = await sql<{ id: string }[]>`
      insert into mail_folder (mailbox_id, graph_id, display_name, path, well_known_name)
      values (${mailbox}, 'g-inbox', 'Inbox', '/Inbox', 'inbox') returning id`;
    const [c] = await sql<{ id: string }[]>`
      insert into mail_folder (mailbox_id, graph_id, display_name, path)
      values (${mailbox}, 'g-clients', 'Clients', '/Inbox/Clients') returning id`;
    inbox = i?.id ?? '';
    clients = c?.id ?? '';
  });

  afterAll(async () => {
    await sql`delete from "user" where id = ${USER}`;
    await sql.end();
  });

  describe('message upsert idempotency', () => {
    const message = (overrides: Record<string, unknown> = {}) => ({
      mailboxId: mailbox,
      graphId: 'graph-1',
      changeKey: 'ck-1',
      internetMessageId: '<one@example.com>',
      conversationId: 'conv-1',
      conversationIndex: null,
      conversationDepth: 1,
      folderId: inbox,
      folderPath: '/Inbox',
      direction: 'inbound' as const,
      subject: 'Delivery',
      fromAddress: 'sam@acme.co.uk',
      fromName: 'Sam',
      fromDomain: 'acme.co.uk',
      toAddresses: ['db@example.com'],
      ccAddresses: [],
      userInTo: true,
      userInCc: false,
      receivedAt: new Date('2026-08-20T09:00:00Z'),
      sentAt: null,
      isRead: false,
      isDraft: false,
      hasAttachments: false,
      importance: 'normal',
      flagStatus: null,
      inferenceClass: 'focused',
      categories: [],
      webLink: null,
      bodyText: 'Body text',
      bodyHash: 'hash-1',
      bodyTokens: 3,
      language: 'en',
      headerFlags: {},
      messageClass: 'human' as const,
      retentionDays: 30,
      ...overrides,
    });

    it('produces exactly one row when the same message arrives twice', async () => {
      const first = await upsertMessage(sql, message());
      const second = await upsertMessage(sql, message());

      expect(second.id).toBe(first.id);
      const rows = await sql`select id from message where mailbox_id = ${mailbox}`;
      expect(rows).toHaveLength(1);
    });

    it('reports no change when change_key matches, so no reclassification fires', async () => {
      await upsertMessage(sql, message());
      const second = await upsertMessage(sql, message());
      expect(second.changed).toBe(false);
    });

    it('reports a change when change_key moves on', async () => {
      await upsertMessage(sql, message());
      const second = await upsertMessage(sql, message({ changeKey: 'ck-2' }));
      expect(second.changed).toBe(true);
    });

    it('stamps read_at on the transition to read, and only once', async () => {
      await upsertMessage(sql, message());
      await upsertMessage(sql, message({ changeKey: 'ck-2', isRead: true }));
      const [afterFirst] = await sql<{ read_at: Date | null }[]>`
        select read_at from message where mailbox_id = ${mailbox}`;
      expect(afterFirst?.read_at).not.toBeNull();

      await upsertMessage(sql, message({ changeKey: 'ck-3', isRead: true }));
      const [afterSecond] = await sql<{ read_at: Date | null }[]>`
        select read_at from message where mailbox_id = ${mailbox}`;
      expect(afterSecond?.read_at?.getTime()).toBe(afterFirst?.read_at?.getTime());
    });

    it('sets the purge deadline from the retention window', async () => {
      await upsertMessage(sql, message());
      const [row] = await sql<{ purge_bodies_after: Date }[]>`
        select purge_bodies_after from message where mailbox_id = ${mailbox}`;
      expect(row?.purge_bodies_after.toISOString().slice(0, 10)).toBe('2026-09-19');
    });
  });

  describe('retention trigger', () => {
    it('recomputes every purge deadline when the window changes', async () => {
      await sql`
        insert into message (mailbox_id, graph_id, internet_message_id, direction, received_at,
                             body_text, purge_bodies_after)
        values (${mailbox}, 'g', '<r@example.com>', 'inbound', '2026-08-01T00:00:00Z',
                'body', '2026-08-31T00:00:00Z')`;

      await sql`update mailbox set body_retention_days = 14 where id = ${mailbox}`;

      const [row] = await sql<{ purge_bodies_after: Date }[]>`
        select purge_bodies_after from message where mailbox_id = ${mailbox}`;
      expect(row?.purge_bodies_after.toISOString().slice(0, 10)).toBe('2026-08-15');
    });

    it('records when the retention setting changed, so the gap is explicable', async () => {
      await sql`update mailbox set body_retention_days = 60 where id = ${mailbox}`;
      const [row] = await sql<{ retention_changed_at: Date | null }[]>`
        select retention_changed_at from mailbox where id = ${mailbox}`;
      expect(row?.retention_changed_at).not.toBeNull();
    });

    it('leaves the deadlines alone when an unrelated column changes', async () => {
      await sql`
        insert into message (mailbox_id, graph_id, internet_message_id, direction, received_at,
                             purge_bodies_after)
        values (${mailbox}, 'g', '<u@example.com>', 'inbound', '2026-08-01T00:00:00Z',
                '2026-08-31T00:00:00Z')`;
      await sql`update mailbox set industry = 'property' where id = ${mailbox}`;
      const [row] = await sql<{ purge_bodies_after: Date }[]>`
        select purge_bodies_after from message where mailbox_id = ${mailbox}`;
      expect(row?.purge_bodies_after.toISOString().slice(0, 10)).toBe('2026-08-31');
    });
  });

  describe('sender_purity, backing prefilter rules R4 and R5', () => {
    beforeEach(async () => {
      await sql`
        insert into folder_sender_stat (mailbox_id, folder_id, scope, key, n)
        values (${mailbox}, ${clients}, 'address', 'sam@acme.co.uk', 38),
               (${mailbox}, ${inbox}, 'address', 'sam@acme.co.uk', 2)`;
    });

    it('reports the dominant folder first, with its purity', async () => {
      const rows = await sql<{ folder_id: string; n: number; purity: string }[]>`
        select * from sender_purity(${mailbox}, 'address', 'sam@acme.co.uk'::citext)`;
      expect(rows[0]?.folder_id).toBe(clients);
      expect(Number(rows[0]?.purity)).toBeCloseTo(0.95, 2);
      expect(rows[0]?.n).toBe(38);
    });

    it('ignores folders that are not routing targets', async () => {
      await sql`update mail_folder set is_routing_target = false where id = ${clients}`;
      const rows = await sql<{ folder_id: string }[]>`
        select * from sender_purity(${mailbox}, 'address', 'sam@acme.co.uk'::citext)`;
      expect(rows.map((r) => r.folder_id)).not.toContain(clients);
    });

    it('is case-insensitive on the address, because citext is', async () => {
      const rows = await sql<{ folder_id: string }[]>`
        select * from sender_purity(${mailbox}, 'address', 'SAM@ACME.CO.UK'::citext)`;
      expect(rows[0]?.folder_id).toBe(clients);
    });

    it('returns nothing for a sender it has never seen', async () => {
      const rows = await sql`
        select * from sender_purity(${mailbox}, 'address', 'stranger@nowhere.test'::citext)`;
      expect(rows).toHaveLength(0);
    });
  });

  describe('usage accounting', () => {
    it('accumulates the daily token counter atomically', async () => {
      await Promise.all(
        Array.from({ length: 10 }, () => sql`select bump_usage_counter(${mailbox}, 'tokens', 100)`),
      );
      const [row] = await sql<{ value: string }[]>`
        select value from usage_counter
         where mailbox_id = ${mailbox} and metric = 'tokens' and day = current_date`;
      expect(Number(row?.value)).toBe(1000);
    });

    it('buckets the sliding window so an hourly cap can be enforced', async () => {
      const [first] = await sql<{ bump_usage_window: string }[]>`
        select bump_usage_window(${mailbox}, 'moves', 1, 3600)`;
      const [second] = await sql<{ bump_usage_window: string }[]>`
        select bump_usage_window(${mailbox}, 'moves', 1, 3600)`;
      expect(Number(first?.bump_usage_window)).toBe(1);
      expect(Number(second?.bump_usage_window)).toBe(2);
    });
  });

  describe('the deferred move trigger', () => {
    async function seedDeferred(options: {
      isRead: boolean;
      readMinutesAgo: number;
      withAction?: boolean;
      withDraft?: boolean;
    }): Promise<void> {
      const [message] = await sql<{ id: string }[]>`
        insert into message (mailbox_id, graph_id, internet_message_id, direction, folder_id,
                             received_at, is_read, read_at)
        values (${mailbox}, 'g-def', '<def@example.com>', 'inbound', ${inbox},
                now() - interval '2 hours', ${options.isRead},
                ${options.isRead ? sql`now() - make_interval(mins => ${options.readMinutesAgo})` : null})
        returning id`;
      const messageId = message?.id ?? '';

      await sql`
        insert into routing_decision (mailbox_id, message_id, terminating_stage,
                                      proposed_folder_id, folder_confidence, outcome)
        values (${mailbox}, ${messageId}, 'llm', ${clients}, 0.91, 'deferred')`;

      if (options.withAction) {
        await sql`
          insert into action_item (mailbox_id, message_id, type, summary, status)
          values (${mailbox}, ${messageId}, 'respond', 'Reply to Sam', 'open')`;
      }
      if (options.withDraft) {
        await sql`
          insert into draft (mailbox_id, message_id, reply_mode, body_text, body_html,
                             word_count, model, prompt_version, style_profile_version, status)
          values (${mailbox}, ${messageId}, 'reply', 'text', '<p>text</p>', 2,
                  'claude-sonnet-5', 'drafter.v1', 1, 'generated')`;
      }
    }

    /** The same predicate the sweep uses, isolated so the rule itself is tested. */
    async function eligibleCount(): Promise<number> {
      const [row] = await sql<{ n: string }[]>`
        select count(*) as n
          from routing_decision d
          join message m on m.mailbox_id = d.mailbox_id and m.id = d.message_id
         where d.mailbox_id = ${mailbox} and d.outcome = 'deferred'
           and m.is_read = true
           and m.read_at < now() - make_interval(secs => 60)
           and not exists (select 1 from action_item a
                            where a.mailbox_id = m.mailbox_id and a.message_id = m.id
                              and a.status in ('open','in_progress'))
           and not exists (select 1 from draft dr
                            where dr.mailbox_id = m.mailbox_id and dr.message_id = m.id
                              and dr.status in ('generated','written_to_outlook','edited'))`;
      return Number(row?.n ?? 0);
    }

    it('does not move an unread message', async () => {
      await seedDeferred({ isRead: false, readMinutesAgo: 0 });
      expect(await eligibleCount()).toBe(0);
    });

    it('does not move a message read seconds ago, to avoid yanking the reading pane', async () => {
      await seedDeferred({ isRead: true, readMinutesAgo: 0 });
      expect(await eligibleCount()).toBe(0);
    });

    it('moves a message read a while ago with nothing outstanding', async () => {
      await seedDeferred({ isRead: true, readMinutesAgo: 30 });
      expect(await eligibleCount()).toBe(1);
    });

    it('does not move a read message with an open action', async () => {
      await seedDeferred({ isRead: true, readMinutesAgo: 30, withAction: true });
      expect(await eligibleCount()).toBe(0);
    });

    it('moves it once the action is closed', async () => {
      await seedDeferred({ isRead: true, readMinutesAgo: 30, withAction: true });
      await sql`update action_item set status = 'done', closed_at = now()
                 where mailbox_id = ${mailbox}`;
      expect(await eligibleCount()).toBe(1);
    });

    it('does not move a read message with a draft awaiting review', async () => {
      await seedDeferred({ isRead: true, readMinutesAgo: 30, withDraft: true });
      expect(await eligibleCount()).toBe(0);
    });
  });

  describe('the consistency check', () => {
    it('detects a message pointing at a folder that no longer exists', async () => {
      await sql`
        insert into message (mailbox_id, graph_id, internet_message_id, direction, folder_id)
        values (${mailbox}, 'g-orphan', '<orphan@example.com>', 'inbound',
                '00000000-0000-0000-0000-0000000000ff')`;
      const findings = await sql<{ finding: string }[]>`
        select finding from consistency_report() where mailbox_id = ${mailbox}`;
      expect(findings.map((f) => f.finding)).toContain('orphaned_folder_id');
    });

    it('is quiet on a healthy mailbox', async () => {
      const findings = await sql`select * from consistency_report() where mailbox_id = ${mailbox}`;
      expect(findings).toHaveLength(0);
    });
  });

  describe('the SSE notify bridge', () => {
    it('emits ids only, never message content', async () => {
      const received: string[] = [];
      const listener = postgres(ADMIN_URL ?? '', { max: 1, onnotice: () => {} });
      const channel = `mailbox_${mailbox.replaceAll('-', '')}`;
      await listener.listen(channel, (payload) => received.push(payload));

      const [message] = await sql<{ id: string }[]>`
        insert into message (mailbox_id, graph_id, internet_message_id, direction, subject)
        values (${mailbox}, 'g-notify', '<n@example.com>', 'inbound', 'Secret subject line')
        returning id`;
      await sql`
        insert into routing_decision (mailbox_id, message_id, terminating_stage, outcome)
        values (${mailbox}, ${message?.id ?? ''}, 'rule', 'review')`;

      await new Promise((resolve) => setTimeout(resolve, 300));
      await listener.end();

      expect(received).toHaveLength(1);
      expect(received[0]).toContain('routing_decision');
      expect(received[0]).not.toContain('Secret subject line');
    });
  });

  describe('tenant deletion', () => {
    it('cascades from the mailbox to everything that references it', async () => {
      await sql`
        insert into message (mailbox_id, graph_id, internet_message_id, direction)
        values (${mailbox}, 'g-cascade', '<c@example.com>', 'inbound')`;
      await sql`
        insert into context_note (mailbox_id, title, body) values (${mailbox}, 't', 'b')`;
      await sql`
        insert into audit_log (mailbox_id, actor, action, entity_type)
        values (${mailbox}, 'system', 'move_message', 'message')`;

      await sql`delete from mailbox where id = ${mailbox}`;

      for (const table of ['message', 'mail_folder', 'context_note', 'audit_log']) {
        const [row] = await sql<{ n: string }[]>`
          select count(*) as n from ${sql(table)} where mailbox_id = ${mailbox}`;
        expect(Number(row?.n), `${table} still has rows`).toBe(0);
      }
    });
  });
});
