/**
 * Better Auth server instance (manifest 1 and architecture spec 4.2).
 *
 * Two hardening changes on top of the default: tokens are written to the
 * encrypted _enc columns and the plaintext columns are nulled, and the
 * Microsoft provider asks for consent on first link so a refresh token is
 * reliably issued.
 */
import { betterAuth } from 'better-auth';
import { Pool } from 'pg';
import { encryptSecret } from '@mailtriage/contracts/crypto';
import { env } from '../env.ts';

const GRAPH_SCOPES = ['offline_access', 'User.Read', 'Mail.ReadWrite', 'MailboxSettings.Read'];

export const auth = betterAuth({
  database: new Pool({ connectionString: env.DATABASE_URL_WEB }),
  secret: env.BETTER_AUTH_SECRET,
  baseURL: env.BETTER_AUTH_URL,
  session: { expiresIn: 60 * 60 * 24 * 30, updateAge: 60 * 60 * 24 },
  socialProviders: {
    microsoft: {
      clientId: env.MS_CLIENT_ID,
      clientSecret: env.MS_CLIENT_SECRET,
      tenantId: 'common',
      prompt: 'consent',
      scope: GRAPH_SCOPES,
    },
  },
  databaseHooks: {
    account: {
      create: { before: async (account) => ({ data: sealTokens(account) }) },
      update: { before: async (account) => ({ data: sealTokens(account) }) },
    },
  },
});

interface AccountLike {
  accessToken?: string | null;
  refreshToken?: string | null;
  accessTokenExpiresAt?: Date | null;
  [key: string]: unknown;
}

/**
 * Better Auth stores accessToken and refreshToken as plaintext columns. We
 * never use them: the values move into the AES-256-GCM _enc columns and the
 * plaintext columns are nulled, which migration 0002 asserts with a check
 * constraint.
 */
function sealTokens(account: AccountLike): Record<string, unknown> {
  const sealed: Record<string, unknown> = { ...account };
  if (account.accessToken) {
    sealed['access_token_enc'] = encryptSecret(account.accessToken, env.TOKEN_ENCRYPTION_KEY);
    sealed['accessToken'] = null;
  }
  if (account.refreshToken) {
    sealed['refresh_token_enc'] = encryptSecret(account.refreshToken, env.TOKEN_ENCRYPTION_KEY);
    sealed['refreshToken'] = null;
  }
  if (account.accessTokenExpiresAt) {
    sealed['token_expires_at'] = account.accessTokenExpiresAt;
  }
  return sealed;
}
