import { redirect } from 'next/navigation';
import { getSession } from '@/lib/session';
import { SignInButton } from '@/components/sign-in-button';

export default async function SignInPage() {
  const session = await getSession();
  if (session) redirect('/triage');

  return (
    <div className="flex min-h-screen items-center justify-center px-6">
      <div className="w-full max-w-sm space-y-6">
        <div className="space-y-2">
          <h1 className="text-lg font-semibold text-neutral-100">Mail Triage</h1>
          <p className="text-sm text-neutral-400">
            Connect a Microsoft 365 mailbox. The system reads mail, files it, and pre-writes
            replies into your Outlook Drafts folder. It never sends anything.
          </p>
        </div>
        <SignInButton />
        <p className="text-xs text-neutral-500">
          Consent covers reading and organising mail and creating drafts. Send permission is not
          requested, and no path in the system transmits mail.
        </p>
      </div>
    </div>
  );
}
