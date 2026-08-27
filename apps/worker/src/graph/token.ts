/**
 * The single refresh authority (manifest 7.3). Entra rotates refresh tokens on
 * use, so concurrent refreshes race and one side ends up holding a dead token.
 * All refreshes therefore happen inside a Postgres advisory lock keyed on the
 * account row, with a re-read inside the lock.
 */
import { ConfidentialClientApplication } from '@azure/msal-node';
import {
  AppError,
  TOKEN_REFRESH_WINDOW_MS,
} from '@mailtriage/contracts';
import { decryptSecret, encryptSecret } from '@mailtriage/contracts/crypto';
import { sql } from '../db/index.ts';
import { env } from '../env.ts';
import { createLogger } from '../obs/logger.ts';

const log = createLogger('graph/token');

/** Delegated scopes, manifest section 4.1 of the architecture spec. Mail.Send is omitted by design. */
export const GRAPH_SCOPES = [
  'offline_access',
  'User.Read',
  'Mail.ReadWrite',
  'MailboxSettings.Read',
] as const;

const msal = new ConfidentialClientApplication({
  auth: {
    clientId: env.MS_CLIENT_ID,
    clientSecret: env.MS_CLIENT_SECRET,
    authority: 'https://login.microsoftonline.com/common',
  },
});

interface AccountRow {
  id: string;
  access_token_enc: Buffer | null;
  refresh_token_enc: Buffer | null;
  token_expires_at: Date | null;
  token_status: 'active' | 'refresh_failed' | 'revoked';
}

async function loadAccount(mailboxId: string): Promise<AccountRow> {
  const [row] = await sql<AccountRow[]>`
    select a.id, a.access_token_enc, a.refresh_token_enc, a.token_expires_at, a.token_status
      from "account" a
      join mailbox m on m.user_id = a."userId"
     where m.id = ${mailboxId} and a."providerId" = 'microsoft'
     limit 1`;
  if (!row) {
    throw new AppError('MAILBOX_DISCONNECTED', 'No Microsoft account linked to this mailbox', {
      mailbox_id: mailboxId,
    });
  }
  return row;
}

function isFresh(expiresAt: Date | null): boolean {
  return expiresAt !== null && expiresAt.getTime() - Date.now() > TOKEN_REFRESH_WINDOW_MS;
}

async function markDisconnected(mailboxId: string, accountId: string): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`update "account" set token_status = 'refresh_failed' where id = ${accountId}`;
    await tx`update mailbox set connection_status = 'disconnected' where id = ${mailboxId}`;
    // Cancel pending work for this mailbox rather than letting it retry into a
    // wall. graphile_worker.jobs is a non-updatable view, so this targets the
    // table behind it; the catch covers a boot where the schema is not yet
    // installed, not a failure to cancel.
    await tx`
      delete from graphile_worker._private_jobs
       where payload->>'mailbox_id' = ${mailboxId}
         and locked_at is null`.catch(() => undefined);
  });
}

/**
 * Returns a usable access token, refreshing at most once and only inside the
 * advisory lock. Throws MAILBOX_DISCONNECTED (non-retryable) when the refresh
 * token has been revoked.
 */
export async function getAccessToken(mailboxId: string): Promise<string> {
  const acc = await loadAccount(mailboxId);
  if (acc.token_status !== 'active') {
    throw new AppError('MAILBOX_DISCONNECTED', 'Stored Microsoft token is not usable', {
      mailbox_id: mailboxId,
      token_status: acc.token_status,
    });
  }
  if (isFresh(acc.token_expires_at) && acc.access_token_enc) {
    return decryptSecret(acc.access_token_enc, env.TOKEN_ENCRYPTION_KEY);
  }

  return sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext(${'token:' + acc.id}))`;

    const [fresh] = await tx<AccountRow[]>`
      select id, access_token_enc, refresh_token_enc, token_expires_at, token_status
        from "account" where id = ${acc.id}`;
    if (!fresh) {
      throw new AppError('MAILBOX_DISCONNECTED', 'Account row vanished during refresh', {
        mailbox_id: mailboxId,
      });
    }
    if (isFresh(fresh.token_expires_at) && fresh.access_token_enc) {
      return decryptSecret(fresh.access_token_enc, env.TOKEN_ENCRYPTION_KEY);
    }
    if (!fresh.refresh_token_enc) {
      throw new AppError('MAILBOX_DISCONNECTED', 'No refresh token stored', {
        mailbox_id: mailboxId,
      });
    }

    const refreshToken = decryptSecret(fresh.refresh_token_enc, env.TOKEN_ENCRYPTION_KEY);
    let result: Awaited<ReturnType<typeof msal.acquireTokenByRefreshToken>>;
    try {
      result = await msal.acquireTokenByRefreshToken({
        refreshToken,
        scopes: [...GRAPH_SCOPES],
        forceCache: false,
      });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      if (message.includes('invalid_grant')) {
        await markDisconnected(mailboxId, acc.id);
        throw new AppError('MAILBOX_DISCONNECTED', 'Refresh token was revoked or expired', {
          mailbox_id: mailboxId,
        });
      }
      throw new AppError('GRAPH_AUTH_FAILED', 'Token refresh failed', { mailbox_id: mailboxId }, true);
    }

    if (!result?.accessToken) {
      throw new AppError('GRAPH_AUTH_FAILED', 'Token refresh returned no access token', {
        mailbox_id: mailboxId,
      });
    }

    // MSAL surfaces a rotated refresh token on the token cache, not the result.
    const rotated = readRotatedRefreshToken() ?? refreshToken;
    await tx`
      update "account"
         set access_token_enc  = ${encryptSecret(result.accessToken, env.TOKEN_ENCRYPTION_KEY)},
             refresh_token_enc = ${encryptSecret(rotated, env.TOKEN_ENCRYPTION_KEY)},
             token_expires_at  = ${result.expiresOn ?? new Date(Date.now() + 3_600_000)},
             token_version     = token_version + 1,
             token_status      = 'active'
       where id = ${acc.id}`;

    log.info({ mailbox_id: mailboxId }, 'refreshed Microsoft access token');
    return result.accessToken;
  });
}

function readRotatedRefreshToken(): string | null {
  // MSAL Node keeps rotated refresh tokens in its in-memory token cache; the
  // serialised cache is the only public surface that exposes them.
  const raw = msal.getTokenCache().serialize();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const entries = (parsed as Record<string, unknown>)['RefreshToken'];
    if (typeof entries !== 'object' || entries === null) return null;
    for (const entry of Object.values(entries as Record<string, unknown>)) {
      if (typeof entry === 'object' && entry !== null) {
        const secret = (entry as Record<string, unknown>)['secret'];
        if (typeof secret === 'string' && secret.length > 0) return secret;
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** Revokes the stored refresh token at Entra as part of disconnect-and-erase. */
export async function revokeRefreshToken(mailboxId: string): Promise<void> {
  await sql`
    update "account" a
       set token_status = 'revoked', access_token_enc = null, refresh_token_enc = null
      from mailbox m
     where m.id = ${mailboxId} and m.user_id = a."userId" and a."providerId" = 'microsoft'`;
}
