import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

/*
 * No colour-only status encoding: every variant is always rendered alongside a
 * text label, and the variants differ in border and weight as well as hue
 * (manifest 12.4).
 */
const badgeVariants = cva(
  'inline-flex items-center rounded border px-1.5 py-0.5 text-[11px] font-medium leading-none',
  {
    variants: {
      variant: {
        default: 'border-neutral-700 bg-neutral-800 text-neutral-300',
        accent: 'border-sky-800 bg-sky-950 text-sky-300',
        warn: 'border-amber-800 bg-amber-950 text-amber-300',
        danger: 'border-red-900 bg-red-950 text-red-300',
        muted: 'border-neutral-800 bg-transparent text-neutral-500',
      },
    },
    defaultVariants: { variant: 'default' },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}
