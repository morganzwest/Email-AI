/**
 * Manifest task 1.5 and 13.1. Contract tests for the Graph client against
 * recorded fixtures: 200, 401 then retry, 429 with Retry-After, 5xx, and a
 * malformed payload.
 *
 * The database and the token broker are stubbed, because what is under test is
 * the client's own contract: the Prefer header on every request, the status
 * table, and the refusal to widen a schema to make a bad payload pass.
 */
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

const loggedCalls: { path: string; status: number | null; throttled: boolean }[] = [];

vi.mock('../../src/db/index.js', () => {
  // A tagged-template stub: the client only writes graph_call_log rows and
  // touches the account row, neither of which this test needs to persist.
  const sql = Object.assign(
    (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.join('?');
      if (text.includes('graph_call_log')) {
        loggedCalls.push({
          path: String(values[3] ?? ''),
          status: (values[4] as number | null) ?? null,
          throttled: Boolean(values[6]),
        });
      }
      return Promise.resolve([]);
    },
    { begin: async (fn: (tx: unknown) => Promise<unknown>) => fn(sql), json: (v: unknown) => v },
  );
  return { sql };
});

const tokenCalls = { count: 0 };
vi.mock('../../src/graph/token.js', () => ({
  getAccessToken: async () => {
    tokenCalls.count += 1;
    return `token-${tokenCalls.count}`;
  },
  GRAPH_SCOPES: [],
  revokeRefreshToken: async () => undefined,
}));

vi.mock('../../src/graph/throttle.js', () => ({
  throttle: { acquire: async () => () => undefined },
  createThrottle: () => ({ acquire: async () => () => undefined }),
}));

const { createGraphClient } = await import('../../src/graph/client.ts');
const { AppError } = await import('@mailtriage/contracts');

const BASE = 'https://graph.microsoft.com/v1.0';
const MAILBOX = '00000000-0000-0000-0000-000000000000';

const capturedHeaders: Record<string, string>[] = [];
const server = setupServer();

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => {
  server.resetHandlers();
  capturedHeaders.length = 0;
  loggedCalls.length = 0;
  tokenCalls.count = 0;
});
afterAll(() => server.close());

function capture(request: Request): void {
  const headers: Record<string, string> = {};
  request.headers.forEach((v, k) => {
    headers[k.toLowerCase()] = v;
  });
  capturedHeaders.push(headers);
}

const MessageSchema = z.object({ id: z.string(), subject: z.string() });

describe('successful requests', () => {
  beforeEach(() => {
    server.use(
      http.get(`${BASE}/me/messages/abc`, ({ request }) => {
        capture(request);
        return HttpResponse.json({ id: 'abc', subject: 'Delivery schedule' });
      }),
    );
  });

  it('parses a 200 through the supplied schema', async () => {
    const client = createGraphClient(MAILBOX, 'corr-1');
    const result = await client.get('/me/messages/abc', MessageSchema);
    expect(result).toEqual({ id: 'abc', subject: 'Delivery schedule' });
  });

  it('sends ImmutableId on every request, with no way to omit it', async () => {
    const client = createGraphClient(MAILBOX, 'corr-1');
    await client.get('/me/messages/abc', MessageSchema);
    expect(capturedHeaders[0]?.['prefer']).toContain('IdType="ImmutableId"');
  });

  it('adds the body-content-type preference when asked, keeping ImmutableId', async () => {
    const client = createGraphClient(MAILBOX, 'corr-1');
    await client.get('/me/messages/abc', MessageSchema, { preferBodyText: true });
    const prefer = capturedHeaders[0]?.['prefer'] ?? '';
    expect(prefer).toContain('IdType="ImmutableId"');
    expect(prefer).toContain('outlook.body-content-type="text"');
  });

  it('threads the correlation id into client-request-id', async () => {
    const client = createGraphClient(MAILBOX, 'corr-42');
    await client.get('/me/messages/abc', MessageSchema);
    expect(capturedHeaders[0]?.['client-request-id']).toBe('corr-42');
  });

  it('logs every call, including the redacted path', async () => {
    const client = createGraphClient(MAILBOX, 'corr-1');
    await client.get('/me/messages/abc', MessageSchema);
    expect(loggedCalls).toHaveLength(1);
    expect(loggedCalls[0]?.status).toBe(200);
    expect(loggedCalls[0]?.path).toBe('/me/messages/{id}');
  });
});

describe('401 handling', () => {
  it('forces one refresh, retries once, and succeeds', async () => {
    let attempts = 0;
    server.use(
      http.get(`${BASE}/me/messages/abc`, () => {
        attempts += 1;
        return attempts === 1
          ? HttpResponse.json({ error: { code: 'InvalidAuthenticationToken', message: 'x' } }, { status: 401 })
          : HttpResponse.json({ id: 'abc', subject: 'ok' });
      }),
    );
    const client = createGraphClient(MAILBOX, 'corr-1');
    const result = await client.get('/me/messages/abc', MessageSchema);
    expect(result.subject).toBe('ok');
    expect(attempts).toBe(2);
    expect(tokenCalls.count).toBe(2);
  });

  it('gives up after the single retry rather than looping', async () => {
    let attempts = 0;
    server.use(
      http.get(`${BASE}/me/messages/abc`, () => {
        attempts += 1;
        return HttpResponse.json({ error: { code: 'x', message: 'y' } }, { status: 401 });
      }),
    );
    const client = createGraphClient(MAILBOX, 'corr-1');
    await expect(client.get('/me/messages/abc', MessageSchema)).rejects.toMatchObject({
      code: 'GRAPH_AUTH_FAILED',
      retryable: false,
    });
    expect(attempts).toBe(2);
  });
});

describe('429 handling', () => {
  it('honours Retry-After and reports the delay on a retryable error', async () => {
    server.use(
      http.get(`${BASE}/me/messages/abc`, () =>
        HttpResponse.json({ error: { code: 'ApplicationThrottled', message: 'slow down' } }, {
          status: 429,
          headers: { 'retry-after': '37' },
        }),
      ),
    );
    const client = createGraphClient(MAILBOX, 'corr-1');
    const error = await client.get('/me/messages/abc', MessageSchema).catch((e: unknown) => e);
    expect(AppError.is(error)).toBe(true);
    if (!AppError.is(error)) throw error;
    expect(error.code).toBe('GRAPH_THROTTLED');
    expect(error.retryable).toBe(true);
    expect(error.retryAfterSeconds).toBe(37);
    expect(loggedCalls[0]?.throttled).toBe(true);
  });
});

describe('5xx handling', () => {
  it('retries a GET and succeeds on a later attempt', async () => {
    let attempts = 0;
    server.use(
      http.get(`${BASE}/me/messages/abc`, () => {
        attempts += 1;
        return attempts < 3
          ? new HttpResponse(null, { status: 503 })
          : HttpResponse.json({ id: 'abc', subject: 'eventually' });
      }),
    );
    const client = createGraphClient(MAILBOX, 'corr-1');
    const result = await client.get('/me/messages/abc', MessageSchema);
    expect(result.subject).toBe('eventually');
    expect(attempts).toBe(3);
  });

  it('never retries a POST in-client, because move is not idempotent', async () => {
    let attempts = 0;
    server.use(
      http.post(`${BASE}/me/messages/abc/move`, () => {
        attempts += 1;
        return new HttpResponse(null, { status: 503 });
      }),
    );
    const client = createGraphClient(MAILBOX, 'corr-1');
    await expect(
      client.post('/me/messages/abc/move', { destinationId: 'f' }, MessageSchema),
    ).rejects.toMatchObject({ retryable: true });
    expect(attempts).toBe(1);
  });
});

describe('404 and 4xx handling', () => {
  it('maps 404 to a non-retryable not-found', async () => {
    server.use(http.get(`${BASE}/me/messages/gone`, () => new HttpResponse(null, { status: 404 })));
    const client = createGraphClient(MAILBOX, 'corr-1');
    await expect(client.get('/me/messages/gone', MessageSchema)).rejects.toMatchObject({
      code: 'GRAPH_NOT_FOUND',
      retryable: false,
    });
  });

  it('recognises a malformed id, which means the Prefer header was lost', async () => {
    server.use(
      http.get(`${BASE}/me/messages/bad`, () =>
        HttpResponse.json({ error: { code: 'ErrorInvalidIdMalformed', message: 'x' } }, { status: 400 }),
      ),
    );
    const client = createGraphClient(MAILBOX, 'corr-1');
    await expect(client.get('/me/messages/bad', MessageSchema)).rejects.toMatchObject({
      code: 'GRAPH_INVALID_ID',
    });
  });
});

describe('malformed payloads', () => {
  it('fails the message rather than widening the schema', async () => {
    server.use(
      http.get(`${BASE}/me/messages/abc`, () => HttpResponse.json({ id: 'abc' })),
    );
    const client = createGraphClient(MAILBOX, 'corr-1');
    await expect(client.get('/me/messages/abc', MessageSchema)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
  });

  it('rejects a body that is not JSON at all', async () => {
    server.use(http.get(`${BASE}/me/messages/abc`, () => HttpResponse.text('<html>oops</html>')));
    const client = createGraphClient(MAILBOX, 'corr-1');
    await expect(client.get('/me/messages/abc', MessageSchema)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
  });

  it('drops unknown fields rather than passing them through', async () => {
    server.use(
      http.get(`${BASE}/me/messages/abc`, () =>
        HttpResponse.json({ id: 'abc', subject: 's', unexpectedNewField: 'surprise' }),
      ),
    );
    const client = createGraphClient(MAILBOX, 'corr-1');
    const result = await client.get('/me/messages/abc', MessageSchema);
    expect(result).not.toHaveProperty('unexpectedNewField');
  });
});

describe('batching', () => {
  it('refuses a batch over the 20 sub-request ceiling', async () => {
    const client = createGraphClient(MAILBOX, 'corr-1');
    const requests = Array.from({ length: 21 }, (_v, i) => ({
      id: String(i),
      method: 'GET' as const,
      url: `/me/messages/${i}`,
    }));
    await expect(client.batch(requests)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });

  it('sends ImmutableId on every sub-request', async () => {
    server.use(
      http.post(`${BASE}/$batch`, async ({ request }) => {
        const body = (await request.json()) as { requests: { headers: Record<string, string> }[] };
        expect(body.requests.every((r) => r.headers['prefer']?.includes('ImmutableId'))).toBe(true);
        return HttpResponse.json({ responses: [{ id: '0', status: 200, body: { id: 'a' } }] });
      }),
    );
    const client = createGraphClient(MAILBOX, 'corr-1');
    const responses = await client.batch([{ id: '0', method: 'GET', url: '/me/messages/a' }]);
    expect(responses[0]?.status).toBe(200);
  });
});

describe('pagination', () => {
  it('follows nextLink to exhaustion', async () => {
    server.use(
      http.get(`${BASE}/me/mailFolders`, () =>
        HttpResponse.json({
          value: [{ id: 'f1', subject: 'one' }],
          '@odata.nextLink': `${BASE}/me/mailFolders?page=2`,
        }),
      ),
    );
    server.use(
      http.get(`${BASE}/me/mailFolders`, ({ request }) =>
        new URL(request.url).searchParams.get('page') === '2'
          ? HttpResponse.json({ value: [{ id: 'f2', subject: 'two' }] })
          : HttpResponse.json({
              value: [{ id: 'f1', subject: 'one' }],
              '@odata.nextLink': `${BASE}/me/mailFolders?page=2`,
            }),
      ),
    );

    const client = createGraphClient(MAILBOX, 'corr-1');
    const seen: string[] = [];
    for await (const page of client.paginate('/me/mailFolders', MessageSchema)) {
      for (const item of page as { id: string }[]) seen.push(item.id);
    }
    expect(seen).toEqual(['f1', 'f2']);
  });
});
