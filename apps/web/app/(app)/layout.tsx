import Link from 'next/link';
import { redirect } from 'next/navigation';
import { getSession } from '@/lib/session';
import { findMailbox } from '@/lib/mailbox';
import { Badge } from '@/components/ui/badge';
import { StreamListener } from '@/components/stream-listener';

const NAV = [
  { href: '/triage', label: 'Triage' },
  { href: '/taxonomy', label: 'Taxonomy' },
  { href: '/voice', label: 'Voice' },
  { href: '/knowledge', label: 'Knowledge' },
  { href: '/activity', label: 'Activity' },
  { href: '/settings', label: 'Settings' },
] as const;

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const session = await getSession();
  if (!session) redirect('/sign-in');
  const mailbox = await findMailbox();

  return (
    <div className="flex min-h-screen flex-col">
      <header className="flex items-center gap-6 border-b border-neutral-800 px-5 py-3">
        <span className="text-sm font-semibold tracking-tight text-neutral-100">Mail Triage</span>
        <nav className="flex items-center gap-4 text-sm">
          {NAV.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              className="text-neutral-400 transition-colors hover:text-neutral-100"
            >
              {item.label}
            </Link>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-3 text-xs text-neutral-400">
          {mailbox ? (
            <>
              <Badge variant={mailbox.automation_mode === 'auto' ? 'accent' : 'muted'}>
                {mailbox.automation_mode}
              </Badge>
              <Badge variant={mailbox.connection_status === 'connected' ? 'default' : 'danger'}>
                {mailbox.connection_status}
              </Badge>
              <span>{mailbox.upn}</span>
            </>
          ) : (
            <Badge variant="warn">no mailbox connected</Badge>
          )}
        </div>
      </header>
      {mailbox ? <StreamListener /> : null}
      <main className="flex-1 overflow-hidden">{children}</main>
    </div>
  );
}
