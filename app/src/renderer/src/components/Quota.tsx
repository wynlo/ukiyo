import { clock } from '../lib/format';
import type { Workspace } from '../lib/store';
import { Hint } from './ui';

/** The reset time in the title bar. It shows only while the image limit is reached. */
export function Quota({ workspaces, now }: { workspaces: Workspace[]; now: number }) {
  const pausedUntil = Math.max(0, ...workspaces.map((w) => w.snapshot?.pausedUntil ?? 0));
  if (pausedUntil <= now) return null;
  return (
    <Hint text="No image is generated before the reset. Queued work starts automatically after it.">
      <div className="no-drag text-[12px] whitespace-nowrap text-pending tabular-nums">Image limit reached, resets at {clock(pausedUntil)}</div>
    </Hint>
  );
}
