/** Liveness plus queue depth, which is what the worker autoscaler reads. */
import { Hono } from 'hono';
import { sql } from '../db/index.ts';

export function healthRoute(): Hono {
  const app = new Hono();

  app.get('/health', async (c) => {
    try {
      const depth = await sql<{ task_identifier: string; n: string }[]>`
        select task_identifier, count(*)::text as n
          from graphile_worker.jobs
         where locked_at is null
         group by task_identifier`;
      return c.json({
        ok: true,
        queue_depth: Object.fromEntries(depth.map((d) => [d.task_identifier, Number(d.n)])),
      });
    } catch {
      return c.json({ ok: false }, 503);
    }
  });

  return app;
}
