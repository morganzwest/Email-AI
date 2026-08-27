/**
 * Onboarding. A signed-in user lands here until a mailbox row exists; every
 * requireMailbox() call redirects to this page rather than erroring.
 *
 * The Connect button enqueues link-mailbox; the worker creates the row and
 * runs the bootstrap. The page polls by refresh until the row appears, then
 * hands over to Triage, where the layout badge carries the sync state onward.
 */
import { redirect } from 'next/navigation';
import { findMailbox } from '@/lib/mailbox';
import { requireSession } from '@/lib/session';
import { ConnectCard } from '@/components/connect-card';

export const dynamic = 'force-dynamic';

export default async function ConnectPage() {
  await requireSession();
  const mailbox = await findMailbox();
  if (mailbox) redirect('/triage');

  return (
    <div className="flex min-h-[calc(100vh-49px)] items-center justify-center px-6">
      <div className="w-full max-w-md space-y-4">
        <h1 className="text-sm font-medium text-neutral-100">Connect your mailbox</h1>
        <p className="text-xs leading-relaxed text-neutral-400">
          Your Microsoft account is linked. Connecting the mailbox starts the first sync: the
          folder tree is read, the last 7 days of mail are mirrored, and the taxonomy and your
          writing style are profiled from what is there. The mailbox starts in shadow mode, so
          nothing is filed or written to Outlook until you promote it in Settings.
        </p>
        <ConnectCard />
      </div>
    </div>
  );
}
