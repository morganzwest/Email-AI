/**
 * Creates the mailbox row for a signed-in user and hands off to bootstrap.
 *
 * Manifest 5.9 gives mailbox creation to the worker: app_web has no insert
 * policy on mailbox, so the web app's connect action can only ask. This task
 * answers. It runs before any mailbox exists, which is why it is keyed on the
 * Better Auth user and why it cannot use the mailbox-scoped Graph client.
 *
 * Identity comes from the idToken Entra issued during consent: oid, tid and
 * preferred_username are exactly the fields the mailbox row needs, and reading
 * them costs no Graph call. When the idToken is missing (a provider quirk, a
 * pruned column), one direct /me call fills the gap; bootstrap-mailbox then
 * reconciles every field against /me regardless, so a stale claim self-heals.
 */
import { z } from 'zod';
import { AppError, jobKey, type TaskPayload } from '@mailtriage/contracts';
import { sql } from '../db/index.ts';
import { getAccessTokenByUserId } from '../graph/token.ts';
import { UserSchema } from '../graph/types.ts';
import { defineTask, enqueue, type TaskContext } from './task-kit.ts';

const GRAPH_ME = 'https://graph.microsoft.com/v1.0/me';

const IdTokenClaimsSchema = z.object({
  oid: z.string().min(1),
  tid: z.string().min(1).optional(),
  preferred_username: z.string().min(1).optional(),
  upn: z.string().min(1).optional(),
  name: z.string().optional(),
});

interface MailboxIdentity {
  readonly msUserId: string;
  readonly tenantId: string;
  readonly upn: string;
  readonly displayName: string | null;
}

/**
 * Decodes the payload of a JWT without verifying it. That is deliberate: this
 * token arrived over TLS from Entra's token endpoint into our own database
 * during the OAuth exchange, so its provenance is the exchange itself, and the
 * claims are only a seed that bootstrap-mailbox re-derives from /me anyway.
 */
export function decodeIdTokenClaims(idToken: string): z.infer<typeof IdTokenClaimsSchema> | null {
  const payload = idToken.split('.')[1];
  if (!payload) return null;
  try {
    const parsed = IdTokenClaimsSchema.safeParse(
      JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')),
    );
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function identityFromGraph(userId: string): Promise<MailboxIdentity> {
  const token = await getAccessTokenByUserId(userId);
  const res = await fetch(GRAPH_ME, {
    headers: {
      authorization: `Bearer ${token}`,
      prefer: 'IdType="ImmutableId"',
      accept: 'application/json',
    },
  });
  if (!res.ok) {
    throw new AppError(
      'GRAPH_AUTH_FAILED',
      `Graph /me returned ${res.status} while linking`,
      { user_id: userId, status: res.status },
      res.status >= 500 || res.status === 429,
    );
  }
  const me = UserSchema.parse(await res.json());
  return {
    msUserId: me.id,
    tenantId: 'unknown',
    upn: me.userPrincipalName,
    displayName: me.displayName ?? null,
  };
}

async function resolveIdentity(userId: string, ctx: TaskContext): Promise<MailboxIdentity> {
  const [account] = await sql<{ idToken: string | null }[]>`
    select "idToken" from "account"
     where "userId" = ${userId} and "providerId" = 'microsoft' limit 1`;
  if (!account) {
    throw new AppError('NOT_FOUND', 'No Microsoft account is linked to this user', {
      user_id: userId,
    });
  }

  const claims = account.idToken ? decodeIdTokenClaims(account.idToken) : null;
  if (claims) {
    const upn = claims.preferred_username ?? claims.upn;
    if (upn) {
      return {
        msUserId: claims.oid,
        tenantId: claims.tid ?? 'unknown',
        upn,
        displayName: claims.name ?? null,
      };
    }
  }

  ctx.log.info('idToken claims unavailable, resolving identity via /me');
  return identityFromGraph(userId);
}

async function run(payload: TaskPayload<'link-mailbox'>, ctx: TaskContext): Promise<void> {
  // Idempotent: a relink of the same Microsoft account converges on one row.
  const [existing] = await sql<{ id: string }[]>`
    select id from mailbox where user_id = ${payload.user_id} limit 1`;

  let mailboxId = existing?.id ?? null;
  if (mailboxId === null) {
    const identity = await resolveIdentity(payload.user_id, ctx);
    const [row] = await sql<{ id: string }[]>`
      insert into mailbox (user_id, ms_user_id, upn, tenant_id, display_name)
      values (${payload.user_id}, ${identity.msUserId}, ${identity.upn}::citext,
              ${identity.tenantId}, ${identity.displayName})
      on conflict (ms_user_id) do update
        set user_id = excluded.user_id,
            connection_status = 'connected'
      returning id`;
    if (!row) {
      throw new AppError('CONFLICT', 'Mailbox insert returned no row', {
        user_id: payload.user_id,
      });
    }
    mailboxId = row.id;
    ctx.log.info({ mailbox_id: mailboxId }, 'mailbox row created');
  } else {
    await sql`update mailbox set connection_status = 'connected' where id = ${mailboxId}`;
    ctx.log.info({ mailbox_id: mailboxId }, 'mailbox already linked, reconnecting');
  }

  await enqueue(
    ctx.helpers,
    'bootstrap-mailbox',
    { mailbox_id: mailboxId, correlation_id: payload.correlation_id },
    { jobKey: jobKey.bootstrapMailbox(mailboxId), jobKeyMode: 'preserve_run_at' },
  );
}

export default defineTask('link-mailbox', run);
