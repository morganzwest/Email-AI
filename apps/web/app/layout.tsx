import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'Mail Triage',
  description: 'Autonomous mail triage and drafting',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  // Dark only: the class is fixed rather than toggled (manifest 1).
  return (
    <html lang="en" className="dark">
      <body className="bg-neutral-950 text-neutral-200">{children}</body>
    </html>
  );
}
