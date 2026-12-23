import { Clapperboard, Search } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Button, cx, Empty } from '../components/ui';
import type { TargetRow } from '@core/bridge/snapshot';
import { inScope, inUse, useScope, type Listed } from '../lib/apps';
import type { Store } from '../lib/store';
import { Stage } from '../stage/Stage';
import { List } from './Targets';

export type StageTarget = { config: string; target: string };

const KINDS: { id: string; label: string; has: (compose: string) => boolean }[] = [
  { id: 'all', label: 'All', has: () => true },
  { id: 'moving', label: 'Moving', has: (compose) => ['strip', 'effect', 'puppet', 'parts', 'split'].includes(compose) },
  { id: 'tiles', label: 'Tiles', has: (compose) => compose === 'tileset' || compose === 'texture' },
  { id: 'still', label: 'Still', has: (compose) => !['strip', 'effect', 'puppet', 'parts', 'split', 'tileset', 'texture'].includes(compose) },
];

/** A target in a Phaser scene, with a list of the targets that have final art. */
export function StageView({ store, shown, onShow, onSetup }: { store: Store; shown?: StageTarget; onShow: (target: StageTarget) => void; onSetup: () => void }) {
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState(() => localStorage.getItem('stage.kind') ?? 'moving');
  const scope = useScope();
  // The targets of each project in the project filter of the header.
  const spaces = inUse(scope, store.workspaces);
  const stamp = spaces.map((w) => `${w.config}@${w.snapshot?.at ?? ''}`).join('|');
  useEffect(() => localStorage.setItem('stage.kind', kind), [kind]);
  const ready = useMemo(() => spaces.map((workspace): Listed<TargetRow> => ({ workspace, rows: (workspace.snapshot?.targets ?? []).filter((row) => row.status.final === 'done' && inScope(scope, workspace, row.group)) })), [stamp, scope]);
  const listed = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const has = KINDS.find((k) => k.id === kind)?.has ?? (() => true);
    return ready.map((entry) => ({ workspace: entry.workspace, rows: entry.rows.filter((row) => has(row.compose) && words.every((w) => row.target.toLowerCase().includes(w) || (row.group ?? '').toLowerCase().includes(w))) })).filter((entry) => entry.rows.length);
  }, [ready, query, kind]);
  const count = listed.reduce((n, entry) => n + entry.rows.length, 0);
  const row = shown && ready.find((entry) => entry.workspace.config === shown.config)?.rows.find((r) => r.target === shown.target);

  if (store.workspaces.length === 0) {
    return (
      <Empty title="No project yet" action={<Button variant="primary" onClick={onSetup}>Add a project</Button>}>
        The Stage plays the art of a project in a Phaser scene.
      </Empty>
    );
  }
  return (
    <div className="flex h-full">
      <div className="flex w-80 shrink-0 flex-col border-r border-line">
        <div className="flex flex-col gap-2 border-b border-line px-3 py-3">
          <div className="relative">
            <Search size={14} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted" />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search targets" spellCheck={false} className="no-drag h-8 w-full rounded-[8px] border border-line bg-bg pr-2 pl-8 text-[13px] outline-none focus:border-accent-text" />
          </div>
          <div className="flex gap-1" role="tablist" aria-label="Kind">
            {KINDS.map((k) => (
              <button key={k.id} type="button" role="tab" aria-selected={kind === k.id} onClick={() => setKind(k.id)} className={cx('no-drag h-6 rounded-full px-2.5 text-[12px] font-medium', kind === k.id ? 'bg-accent text-white' : 'bg-raised text-muted hover:text-text')}>
                {k.label}
              </button>
            ))}
          </div>
        </div>
        <div className="min-h-0 flex-1">
          {count ? <List listed={listed} selected={row ? shown : undefined} onSelect={onShow} filter={`${scope.config ?? ''}|${scope.app ?? ''}|${scope.sort}|${query}|${kind}`} /> : <div className="p-4 text-[12.5px] text-muted">{spaces.some((w) => !w.snapshot && !w.error) ? 'Reading the project…' : 'No target with final art matches.'}</div>}
        </div>
        <div className="border-t border-line px-3 py-1.5 text-[11.5px] text-muted">{count} targets with final art</div>
      </div>
      <div className="min-w-0 flex-1">
        {shown && row ? (
          <div className="flex h-full flex-col">
            <div className="flex items-baseline gap-2 border-b border-line px-4 py-2">
              <span className="selectable font-mono text-[13.5px] font-medium">{row.target}</span>
              <span className="text-[12px] text-muted">
                {row.group ?? 'no group'} · {row.compose}
              </span>
            </div>
            <div className="min-h-0 flex-1">
              <Stage key={`${shown.config}:${row.target}`} config={shown.config} target={row.target} version={row.thumbAt} keys />
            </div>
          </div>
        ) : (
          <Empty icon={<Clapperboard size={28} />} title="Choose a target">
            The Stage shows a strip as an animation, a puppet or a split with its clips, a tileset as a map, and other art at its pivot. It uses the placement data of motion.gif.
          </Empty>
        )}
      </div>
    </div>
  );
}
