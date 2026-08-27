import * as React from 'react';
import { cn } from '@/lib/utils';

export function ScrollArea({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn(
        'overflow-y-auto [scrollbar-color:theme(colors.neutral.700)_transparent] [scrollbar-width:thin]',
        className,
      )}
      {...props}
    />
  );
}
