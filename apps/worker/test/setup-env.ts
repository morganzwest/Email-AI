/**
 * Both apps parse their environment at module load and crash on failure, which
 * is the behaviour we want in production and an obstacle in unit tests. This
 * supplies a syntactically valid but entirely fake environment; nothing here
 * reaches a real service, because unit tests make no network calls and contract
 * tests answer from MSW.
 */
process.env['NODE_ENV'] ??= 'test';
process.env['APP_URL'] ??= 'http://localhost:3000';
process.env['LOG_LEVEL'] ??= 'error';
// Integration tests drive real task handlers, whose module-level clients read
// this at first import; pointing it at the integration database makes the
// handler write where the assertions read. Unit tests never open it.
process.env['DATABASE_URL_WORKER'] ??=
  process.env['INTEGRATION_DATABASE_URL'] ??
  'postgres://app_worker:test@localhost:5432/mailtriage_test';
process.env['DATABASE_URL_WEB'] ??= 'postgres://app_web:test@localhost:5432/mailtriage_test';
process.env['DATABASE_URL_AUTH'] ??= 'postgres://app_auth:test@localhost:5432/mailtriage_test';
process.env['MS_CLIENT_ID'] ??= '00000000-0000-0000-0000-000000000000';
process.env['MS_CLIENT_SECRET'] ??= 'test-secret';
process.env['TOKEN_ENCRYPTION_KEY'] ??= '0'.repeat(64);
process.env['WEBHOOK_PUBLIC_URL'] ??= 'https://worker.test';
process.env['ANTHROPIC_API_KEY'] ??= 'sk-ant-test';
process.env['VOYAGE_API_KEY'] ??= 'test-voyage-key';
process.env['BETTER_AUTH_SECRET'] ??= 'x'.repeat(32);
process.env['BETTER_AUTH_URL'] ??= 'http://localhost:3000';
