/**
 * Better Auth server instance (manifest 1 and architecture spec 4.2).
 *
 * It connects as app_auth, a role whose grants stop at the four auth tables
 * (migration 0013): a leaked auth connection string yields no mail, and the
 * web pool keeps yielding no tokens.
 *
 * Two hardening changes on top of the default: tokens are written to the
 * encrypted _enc columns and the plaintext columns are nulled (the check
 * constraint in migration 0002 makes this non-optional), and the Microsoft
 * provider asks for consent on first link so a refresh token is reliably
 * issued.
 *
 * The _enc columns are declared as additionalFields because Better Auth's
 * adapter drops any field its schema does not know about: without the
 * declaration the databaseHooks sealing below is silently discarded and every
 * sign-in dies on account_no_plaintext_tokens. The values travel as bytea hex
 * literals ("\x...") so the pg driver hands Postgres exactly the bytes the
 * worker's decryptSecret expects back.
 */
import { betterAuth } from 'better-auth';
import { Pool } from 'pg';
import { encryptSecret } from '@mailtriage/contracts/crypto';
import { env } from '../env.ts';

const GRAPH_SCOPES = ['offline_access', 'User.Read', 'Mail.ReadWrite', 'MailboxSettings.Read'];

export const auth = betterAuth({
  database: new Pool({ connectionString: env.DATABASE_URL_AUTH, max: 10 }),
  secret: env.BETTER_AUTH_SECRET,
  baseURL: env.BETTER_AUTH_URL,
  session: { expiresIn: 60 * 60 * 24 * 30, updateAge: 60 * 60 * 24 },
  account: {
    additionalFields: {
      access_token_enc: { type: 'string', required: false, input: true },
      refresh_token_enc: { type: 'string', required: false, input: true },
      token_expires_at: { type: 'date', required: false, input: true },
    },
  },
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

/** A bytea hex literal Postgres parses back into exactly these bytes. */
function seal(plaintext: string): string {
  return `\\x${encryptSecret(plaintext, env.TOKEN_ENCRYPTION_KEY).toString('hex')}`;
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
    sealed['access_token_enc'] = seal(account.accessToken);
    sealed['accessToken'] = null;
  }
  if (account.refreshToken) {
    sealed['refresh_token_enc'] = seal(account.refreshToken);
    sealed['refreshToken'] = null;
  }
  if (account.accessTokenExpiresAt) {
    sealed['token_expires_at'] = account.accessTokenExpiresAt;
  }
  return sealed;
}
