/**
 * Hand-rolled Graph client over undici (manifest 7.1). Node 22's global fetch
 * is undici's, so this uses it directly rather than importing a second copy of
 * the same implementation, which also keeps the client interceptable by the
 * contract tests.
 *
 * Invariants live here, not in callers: the ImmutableId Prefer header is on
 * every request, every request takes a throttle slot, and every request writes
 * a graph_call_log row.
 */
import { z, type ZodType } from 'zod';
import { AppError, GRAPH_BATCH_SIZE } from '@mailtriage/contracts';
import { sql } from '../db/index.ts';
import { createLogger } from '../obs/logger.ts';
import { getAccessToken } from './token.ts';
import { throttle } from './throttle.ts';
import {
  BatchResponseSchema,
  GraphErrorSchema,
  collectionOf,
  type BatchRequest,
  type BatchResponseItem,
} from './types.ts';

const GRAPH_BASE = 'https://graph.microsoft.com/v1.0';
const MAX_5XX_RETRIES = 3;
const BASE_5XX_DELAY_MS = 1_000;

const log = createLogger('graph/client');

export interface GraphOpts {
  /** Adds outlook.body-content-type="text" so Graph converts HTML server side. */
  preferBodyText?: boolean;
  /** Adds outlook.timezone so datetimes come back in the mailbox's zone. */
  timezone?: string;
  extraPrefer?: string[];
  signal?: AbortSignal;
}

export interface GraphClient {
  get<T>(path: string, schema: ZodType<T>, opts?: GraphOpts): Promise<T>;
  post<T>(path: string, body: unknown, schema: ZodType<T>, opts?: GraphOpts): Promise<T>;
  patch<T>(path: string, body: unknown, schema: ZodType<T>, opts?: GraphOpts): Promise<T>;
  delete(path: string, opts?: GraphOpts): Promise<void>;
  batch(requests: BatchRequest[]): Promise<BatchResponseItem[]>;
  paginate<T>(path: string, schema: ZodType<T>, opts?: GraphOpts): AsyncIterable<T[]>;
}

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

function decorrelatedJitter(attempt: number): number {
  const ceiling = BASE_5XX_DELAY_MS * 3 ** attempt;
  return BASE_5XX_DELAY_MS + Math.random() * (ceiling - BASE_5XX_DELAY_MS);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function absoluteUrl(path: string): string {
  return path.startsWith('http') ? path : `${GRAPH_BASE}${path.startsWith('/') ? path : `/${path}`}`;
}

function buildPrefer(opts: GraphOpts | undefined): string {
  // Invariant 1: IdType="ImmutableId" is on every request. There is no option
  // to omit it; mixing id types produces ErrorInvalidIdMalformed.
  const parts = ['IdType="ImmutableId"'];
  if (opts?.preferBodyText) parts.push('outlook.body-content-type="text"');
  if (opts?.timezone) parts.push(`outlook.timezone="${opts.timezone}"`);
  if (opts?.extraPrefer) parts.push(...opts.extraPrefer);
  return parts.join(', ');
}

interface RawResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
}

export function createGraphClient(mailboxId: string, correlationId: string): GraphClient {
  async function logCall(
    method: Method,
    path: string,
    status: number | null,
    durationMs: number,
    throttled: boolean,
    retryAfter: number | null,
    requestId: string | null,
  ): Promise<void> {
    await sql`
      insert into graph_call_log
        (mailbox_id, correlation_id, method, path, status, duration_ms, throttled, retry_after_s, request_id)
      values (${mailboxId}::uuid, ${correlationId}, ${method}, ${redactPath(path)}, ${status},
              ${durationMs}, ${throttled}, ${retryAfter}, ${requestId})`.catch((e: unknown) => {
      log.warn({ mailbox_id: mailboxId, err: String(e) }, 'graph_call_log write failed');
    });
  }

  async function raw(
    method: Method,
    path: string,
    body: unknown,
    opts: GraphOpts | undefined,
    attempt = 0,
  ): Promise<RawResponse> {
    const release = await throttle.acquire(mailboxId, opts?.signal);
    const started = Date.now();
    let status: number | null = null;
    let requestId: string | null = null;
    let retryAfter: number | null = null;
    let throttled = false;
    try {
      const token = await getAccessToken(mailboxId);
      const headers: Record<string, string> = {
        authorization: `Bearer ${token}`,
        prefer: buildPrefer(opts),
        'client-request-id': correlationId,
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      };
      const res = await fetch(absoluteUrl(path), {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: opts?.signal,
      });
      status = res.status;
      requestId = res.headers.get('request-id');
      const text = await res.text();
      const headerRecord: Record<string, string> = {};
      res.headers.forEach((v, k) => {
        headerRecord[k.toLowerCase()] = v;
      });

      if (status === 429) {
        throttled = true;
        retryAfter = Number(headerRecord['retry-after'] ?? '30');
        throw new AppError(
          'GRAPH_THROTTLED',
          'Graph throttled the request',
          { mailbox_id: mailboxId, path: redactPath(path), retry_after_s: retryAfter },
          true,
        );
      }
      if (status >= 500 && status < 600) {
        if (attempt < MAX_5XX_RETRIES && isRetryableMethod(method)) {
          await sleep(decorrelatedJitter(attempt));
          return raw(method, path, body, opts, attempt + 1);
        }
        throw new AppError(
          'VALIDATION_FAILED',
          `Graph returned ${status}`,
          { mailbox_id: mailboxId, path: redactPath(path), status },
          true,
        );
      }
      if (status === 401) {
        throw new AppError('GRAPH_AUTH_FAILED', 'Graph rejected the access token', {
          mailbox_id: mailboxId,
          status,
        });
      }
      if (status === 403) {
        throw new AppError('GRAPH_AUTH_FAILED', 'Graph refused the request', {
          mailbox_id: mailboxId,
          status,
        });
      }
      if (status === 404) {
        throw new AppError('GRAPH_NOT_FOUND', 'Graph resource not found', {
          mailbox_id: mailboxId,
          path: redactPath(path),
        });
      }
      if (status >= 400) {
        const code = parseGraphErrorCode(text);
        if (code === 'ErrorInvalidIdMalformed') {
          throw new AppError('GRAPH_INVALID_ID', 'Graph rejected the message id', {
            mailbox_id: mailboxId,
            graph_code: code,
          });
        }
        throw new AppError('VALIDATION_FAILED', `Graph returned ${status}`, {
          mailbox_id: mailboxId,
          status,
          graph_code: code,
        });
      }
      return { status, headers: headerRecord, text };
    } finally {
      release();
      await logCall(method, path, status, Date.now() - started, throttled, retryAfter, requestId);
    }
  }

  /**
   * 401 forces a single refresh-and-retry before the error escapes; the token
   * broker itself decides whether the mailbox is disconnected.
   */
  async function request(
    method: Method,
    path: string,
    body: unknown,
    opts: GraphOpts | undefined,
  ): Promise<RawResponse> {
    try {
      return await raw(method, path, body, opts);
    } catch (e) {
      if (AppError.is(e) && e.code === 'GRAPH_AUTH_FAILED' && e.context['status'] === 401) {
        await sql`
          update "account" a set token_expires_at = now()
            from mailbox m
           where m.id = ${mailboxId} and m.user_id = a."userId" and a."providerId" = 'microsoft'`;
        try {
          return await raw(method, path, body, opts);
        } catch (retryError) {
          await sql`update mailbox set connection_status = 'disconnected' where id = ${mailboxId}`;
          throw retryError;
        }
      }
      throw e;
    }
  }

  function parseJson<T>(text: string, schema: ZodType<T>, path: string): T {
    let json: unknown;
    try {
      json = text.length === 0 ? {} : JSON.parse(text);
    } catch {
      throw new AppError('VALIDATION_FAILED', 'Graph returned a body that is not JSON', {
        mailbox_id: mailboxId,
        path: redactPath(path),
      });
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      throw new AppError('VALIDATION_FAILED', 'Graph payload failed schema validation', {
        mailbox_id: mailboxId,
        path: redactPath(path),
        issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.code}`),
      });
    }
    return parsed.data;
  }

  return {
    async get(path, schema, opts) {
      const res = await request('GET', path, undefined, opts);
      return parseJson(res.text, schema, path);
    },
    async post(path, body, schema, opts) {
      const res = await request('POST', path, body, opts);
      return parseJson(res.text, schema, path);
    },
    async patch(path, body, schema, opts) {
      const res = await request('PATCH', path, body, opts);
      return parseJson(res.text, schema, path);
    },
    async delete(path, opts) {
      await request('DELETE', path, undefined, opts);
    },
    async batch(requests) {
      if (requests.length > GRAPH_BATCH_SIZE) {
        throw new AppError('VALIDATION_FAILED', 'Batch exceeds the 20 sub-request ceiling', {
          size: requests.length,
        });
      }
      const res = await request(
        'POST',
        '/$batch',
        {
          requests: requests.map((r) => ({
            id: r.id,
            method: r.method,
            url: r.url,
            body: r.body,
            headers: {
              prefer: 'IdType="ImmutableId", outlook.body-content-type="text"',
              ...(r.body === undefined ? {} : { 'content-type': 'application/json' }),
              ...r.headers,
            },
          })),
        },
        undefined,
      );
      return parseJson(res.text, BatchResponseSchema, '/$batch').responses;
    },
    async *paginate(path, schema, opts) {
      const collection = collectionOf(schema as ZodType<unknown>);
      type Page = z.infer<typeof collection>;
      let next: string | null = path;
      while (next !== null) {
        const res = await request('GET', next, undefined, opts);
        const page: Page = parseJson(res.text, collection, next);
        yield page.value as never[];
        next = page['@odata.nextLink'] ?? null;
      }
    },
  };
}

function isRetryableMethod(method: Method): boolean {
  // Never retry a non-idempotent POST in-client; move and createReply retries
  // are handled at the task level with state checks (manifest 7.1).
  return method === 'GET' || method === 'PATCH' || method === 'DELETE';
}

function parseGraphErrorCode(text: string): string | null {
  try {
    const parsed = GraphErrorSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data.error.code : null;
  } catch {
    return null;
  }
}

/** Message ids appear in paths; they are opaque but still mailbox-identifying. */
function redactPath(path: string): string {
  return path.replace(/\/messages\/[^/?]+/g, '/messages/{id}').split('?')[0] ?? path;
}

/** A delta or paged collection where the caller needs the deltaLink back. */
export const DeltaEnvelope = <T extends ZodType<unknown>>(item: T) =>
  z.object({
    value: z.array(item),
    '@odata.nextLink': z.string().optional(),
    '@odata.deltaLink': z.string().optional(),
  });
