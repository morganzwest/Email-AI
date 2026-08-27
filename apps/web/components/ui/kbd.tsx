import * as React from 'react';
import { cn } from '@/lib/utils';

/** The triage screen is keyboard-driven, so shortcuts are shown, not hidden. */
export function Kbd({ className, ...props }: React.HTMLAttributes<HTMLElement>) {
  return (
    <kbd
      className={cn(
        'rounded border border-neutral-700 bg-neutral-800 px-1 py-0.5 font-mono text-[10px] text-neutral-400',
        className,
      )}
      {...props}
    />
  );
}
