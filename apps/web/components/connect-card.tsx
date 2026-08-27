'use client';
import { useEffect, useState, useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { connectMailbox } from '@/actions/mailbox';
import { Button } from '@/components/ui/button';

const POLL_MS = 3_000;

export function ConnectCard() {
  const router = useRouter();
  const [requested, setRequested] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  // Once the link is requested, the worker creates the mailbox row out of
  // band; polling by refresh lets the server page redirect to /triage the
  // moment it exists.
  useEffect(() => {
    if (!requested) return;
    const timer = setInterval(() => router.refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [requested, router]);

  return (
    <div className="space-y-2">
      <Button
        size="lg"
        className="w-full"
        disabled={pending || requested}
        onClick={() =>
          startTransition(async () => {
            const result = await connectMailbox();
            if (result.ok) {
              setRequested(true);
              setError(null);
            } else {
              setError(result.detail ?? result.error);
            }
          })
        }
      >
        {requested ? 'Connecting… this page will continue automatically' : 'Connect mailbox'}
      </Button>
      {error ? <p className="text-xs text-red-300">Could not start the connection: {error}</p> : null}
      {requested ? (
        <p className="text-xs text-neutral-500">
          The worker is enumerating folders and backfilling mail. A large mailbox takes a few
          minutes; it is safe to leave this page.
        </p>
      ) : null}
    </div>
  );
}
