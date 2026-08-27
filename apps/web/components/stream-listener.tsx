'use client';
/**
 * Manifest 12.3. The SSE client: payloads carry ids only, never content, so the
 * only sensible reaction is to refresh the server-rendered view.
 */
import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

export function StreamListener() {
  const router = useRouter();

  useEffect(() => {
    const source = new EventSource('/api/stream');
    const onUpdate = () => router.refresh();
    source.addEventListener('mailbox', onUpdate);
    source.onerror = () => {
      // EventSource reconnects on its own; a dropped stream is not an error the
      // user needs to see, because delta reconciliation is the real guarantee.
    };
    return () => {
      source.removeEventListener('mailbox', onUpdate);
      source.close();
    };
  }, [router]);

  return null;
}
