/**
 * Per-mailbox concurrency and rate limiting (manifest 7.2).
 *
 * Two layers: an in-process semaphore capping concurrent requests per mailbox,
 * and a sliding-window counter capping 8,000 requests per 10 minutes per
 * mailbox, which is 80 percent of the Graph limit. Because the worker may scale
 * to multiple machines the window is backed by a counter row in usage_window,
 * not by process memory. Exceeding the window delays rather than throwing.
 */
import { GRAPH_WINDOW_MINUTES, GRAPH_WINDOW_REQUESTS } from '@mailtriage/contracts';
import { sql } from '../db/index.ts';
import { env } from '../env.ts';

export type Release = () => void;

export interface Throttle {
  acquire(mailboxId: string, signal?: AbortSignal): Promise<Release>;
}

interface Gate {
  inFlight: number;
  readonly waiters: Array<() => void>;
}

const WINDOW_SECONDS = GRAPH_WINDOW_MINUTES * 60;
const WINDOW_POLL_MS = 2_000;

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(new Error('aborted'));
      },
      { once: true },
    );
  });
}

export function createThrottle(limit = env.MAX_CONCURRENT_GRAPH_PER_MAILBOX): Throttle {
  const gates = new Map<string, Gate>();

  function gateFor(mailboxId: string): Gate {
    let g = gates.get(mailboxId);
    if (!g) {
      g = { inFlight: 0, waiters: [] };
      gates.set(mailboxId, g);
    }
    return g;
  }

  async function acquireSlot(mailboxId: string, signal?: AbortSignal): Promise<Release> {
    const gate = gateFor(mailboxId);
    if (gate.inFlight >= limit) {
      await new Promise<void>((resolve, reject) => {
        gate.waiters.push(resolve);
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    }
    gate.inFlight += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      gate.inFlight -= 1;
      const next = gate.waiters.shift();
      if (next) next();
      else if (gate.inFlight === 0) gates.delete(mailboxId);
    };
  }

  async function waitForWindow(mailboxId: string, signal?: AbortSignal): Promise<void> {
    for (;;) {
      const [row] = await sql<{ bump_usage_window: string }[]>`
        select bump_usage_window(${mailboxId}::uuid, 'graph_calls', 1, ${WINDOW_SECONDS})`;
      const used = Number(row?.bump_usage_window ?? 0);
      if (used <= GRAPH_WINDOW_REQUESTS) return;
      // Over the window: give the slot back and wait for the bucket to roll.
      await sql`select bump_usage_window(${mailboxId}::uuid, 'graph_calls', -1, ${WINDOW_SECONDS})`;
      await delay(WINDOW_POLL_MS, signal);
    }
  }

  return {
    async acquire(mailboxId, signal) {
      const release = await acquireSlot(mailboxId, signal);
      try {
        await waitForWindow(mailboxId, signal);
      } catch (e) {
        release();
        throw e;
      }
      return release;
    },
  };
}

export const throttle = createThrottle();
