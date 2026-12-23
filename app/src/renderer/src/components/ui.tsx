import * as Tip from '@radix-ui/react-tooltip';
import type { ButtonHTMLAttributes, ReactNode } from 'react';

export const cx = (...names: (string | false | null | undefined)[]) => names.filter(Boolean).join(' ');

/** The Ukiyo mark: a circle cut by one wave. It takes the text colour. */
export function Mark({ size = 20, className }: { size?: number; className?: string }) {
  const id = `mark-${size}`;
  return (
    <svg width={size} height={size} viewBox="0 0 100 100" className={className} aria-hidden="true">
      <mask id={id}>
        <rect width="100" height="100" fill="#fff" />
        <path d="M2 55 C 20 37, 36 37, 50 50 S 80 63, 98 45" fill="none" stroke="#000" strokeWidth="10" strokeLinecap="round" />
      </mask>
      <circle cx="50" cy="50" r="42" fill="currentColor" mask={`url(#${id})`} />
    </svg>
  );
}

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'ghost' | 'danger'; size?: 'sm' | 'md'; icon?: ReactNode };

export function Button({ variant = 'secondary', size = 'md', icon, className, children, ...rest }: ButtonProps) {
  return (
    <button
      type="button"
      className={cx(
        'no-drag inline-flex items-center justify-center gap-1.5 rounded-[8px] font-medium whitespace-nowrap transition-colors disabled:opacity-45 disabled:pointer-events-none',
        size === 'sm' ? 'h-7 px-2.5 text-[12.5px]' : 'h-9 px-3.5 text-[13px]',
        variant === 'primary' && 'bg-accent text-white hover:bg-accent-hover',
        variant === 'secondary' && 'bg-raised text-text border border-line hover:border-muted/50',
        variant === 'ghost' && 'text-muted hover:text-text hover:bg-raised',
        variant === 'danger' && 'bg-raised text-rejected border border-line hover:border-rejected/60',
        className,
      )}
      {...rest}
    >
      {icon}
      {children}
    </button>
  );
}

/** A small square button with an icon. `label` is its name for a screen reader and its tooltip. */
export function IconButton({ label, children, className, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string }) {
  return (
    <Hint text={label}>
      <button type="button" aria-label={label} className={cx('no-drag inline-flex h-7 w-7 items-center justify-center rounded-[7px] text-muted hover:bg-raised hover:text-text disabled:opacity-40 disabled:pointer-events-none', className)} {...rest}>
        {children}
      </button>
    </Hint>
  );
}

export type Tone = 'pending' | 'approved' | 'rejected' | 'blocked' | 'accent' | 'muted';
const toneText: Record<Tone, string> = { pending: 'text-pending', approved: 'text-approved', rejected: 'text-rejected', blocked: 'text-blocked', accent: 'text-accent-text', muted: 'text-muted' };
const toneBg: Record<Tone, string> = { pending: 'bg-pending/15', approved: 'bg-approved/15', rejected: 'bg-rejected/15', blocked: 'bg-blocked/20', accent: 'bg-accent/20', muted: 'bg-muted/15' };
const toneDot: Record<Tone, string> = { pending: 'bg-pending', approved: 'bg-approved', rejected: 'bg-rejected', blocked: 'bg-blocked', accent: 'bg-accent-text', muted: 'bg-muted' };

export function Chip({ tone, children, pulse }: { tone: Tone; children: ReactNode; pulse?: boolean }) {
  return (
    <span className={cx('inline-flex h-5 items-center gap-1.5 rounded-full px-2 text-[11.5px] font-semibold whitespace-nowrap', toneText[tone], toneBg[tone])}>
      <span className={cx('h-1.5 w-1.5 rounded-full', toneDot[tone], pulse && 'animate-pulse')} />
      {children}
    </span>
  );
}

export function Hint({ text, children }: { text: ReactNode; children: ReactNode }) {
  return (
    <Tip.Root>
      <Tip.Trigger asChild>{children}</Tip.Trigger>
      <Tip.Portal>
        <Tip.Content sideOffset={6} className="z-50 max-w-72 rounded-[8px] border border-line bg-raised px-2.5 py-1.5 text-[12px] leading-snug text-text shadow-lg shadow-black/40">
          {text}
        </Tip.Content>
      </Tip.Portal>
    </Tip.Root>
  );
}

/** The empty state of a view: a title, one sentence and an optional button. */
export function Empty({ icon, title, children, action }: { icon?: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-8 text-center">
      {icon && <div className="text-muted/70">{icon}</div>}
      <div className="text-[15px] font-semibold">{title}</div>
      {children && <div className="max-w-md text-[13px] text-muted">{children}</div>}
      {action && <div className="mt-2 flex gap-2">{action}</div>}
    </div>
  );
}

export function Card({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cx('rounded-[12px] border border-line bg-surface', className)}>{children}</div>;
}

export function Mono({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cx('selectable font-mono text-[12.5px]', className)}>{children}</span>;
}

export function Banner({ tone, children, action }: { tone: 'rejected' | 'pending' | 'accent'; children: ReactNode; action?: ReactNode }) {
  return (
    <div role="status" className={cx('flex items-center gap-3 rounded-[10px] border px-3.5 py-2.5 text-[13px]', tone === 'rejected' && 'border-rejected/40 bg-rejected/10', tone === 'pending' && 'border-pending/40 bg-pending/10', tone === 'accent' && 'border-accent/40 bg-accent/10')}>
      <div className="selectable min-w-0 flex-1">{children}</div>
      {action}
    </div>
  );
}
