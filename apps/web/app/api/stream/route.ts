/**
 * Manifest 12.3. The SSE bridge over Postgres LISTEN/NOTIFY.
 *
 * A dedicated connection outside the pool issues LISTEN for the session's
 * mailbox channel and forwards payloads as SSE events. Payloads carry ids only,
 * never content.
 */
import { findMailbox } from '@/lib/mailbox';
import { listenerConnection } from '@/lib/db';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const HEARTBEAT_MS = 25_000;

export async function GET(request: Request): Promise<Response> {
  const mailbox = await findMailbox();
  if (!mailbox) return new Response(null, { status: 404 });
  const channel = `mailbox_${mailbox.id.replaceAll('-', '')}`;

  const sql = listenerConnection();
  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const send = (event: string, data: string): void => {
        if (closed) return;
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${data}\n\n`));
      };

      const listener = await sql.listen(channel, (payload) => {
        send('mailbox', payload);
      });

      const heartbeat = setInterval(() => {
        if (closed) return;
        controller.enqueue(encoder.encode(': keep-alive\n\n'));
      }, HEARTBEAT_MS);

      const close = async (): Promise<void> => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        // Always UNLISTEN; a leaked listener holds a connection open for the
        // life of the process.
        await listener.unlisten().catch(() => undefined);
        await sql.end({ timeout: 1 }).catch(() => undefined);
        controller.close();
      };

      request.signal.addEventListener('abort', () => void close(), { once: true });
      send('mailbox', JSON.stringify({ table: 'connected', op: 'OPEN', id: mailbox.id }));
    },
  });

  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    },
  });
}
