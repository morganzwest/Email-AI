'use client';
import { useState } from 'react';
import { signIn } from '@/lib/auth-client';
import { Button } from '@/components/ui/button';

export function SignInButton() {
  const [pending, setPending] = useState(false);

  return (
    <Button
      size="lg"
      className="w-full"
      disabled={pending}
      onClick={() => {
        setPending(true);
        void signIn.social({ provider: 'microsoft', callbackURL: '/triage' });
      }}
    >
      {pending ? 'Redirecting to Microsoft…' : 'Continue with Microsoft'}
    </Button>
  );
}
