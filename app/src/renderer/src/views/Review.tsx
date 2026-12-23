import { Check, ChevronRight, ClipboardCopy, ExternalLink, ListChecks, RotateCcw, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TargetDetail } from '@core/bridge/snapshot';
import type { ReviewItem } from '@core/review/proof';
import { Banner, Button, Chip, cx, Empty, Hint, Mono, type Tone } from '../components/ui';
import { call, errorText, fileUrl } from '../lib/api';
import { plural } from '../lib/format';
import { sessionOf, useSessionTitles } from '../lib/sessions';
import type { Store, Workspace } from '../lib/store';
import { Stage } from '../stage/Stage';
import { useActive } from '../lib/active';
import { inScope, inSections, projectName, useScope } from '../lib/apps';

type Status = 'pending' | 'rejected';
type Row = ReviewItem & { config: string; project: string; root: string; key: string };
type Reject = { row: Row; note: string };

const KIND: Record<ReviewItem['kind'], { label: string; hint: string }> = {
  art: { label: 'art', hint: 'One asset' },
  tiles: { label: 'tiles', hint: 'Every tile of the target together: they fit only each other' },
  multipart: { label: 'multipart', hint: 'Every part of the target, with its motion' },
  lights: { label: 'lights', hint: 'The light points of an asset' },
  wind: { label: 'wind', hint: 'The wind and light effects of an asset' },
};
const tone: Record<string, Tone> = { pending: 'pending', rejected: 'rejected', approved: 'approved' };
const keyOf = (config: string, item: ReviewItem) => `${config}|${item.kind}|${item.target}|${item.assets.join(',')}`;
const nameOf = (workspace: Workspace) => workspace.snapshot?.root.split('/').at(-1) ?? workspace.config.split('/').at(-2) ?? 'project';

/** The prompt for the agent session of a project: what was rejected, why, and the standard next steps. */
function promptFor(rejects: Reject[]): string {
  const byProject = new Map<string, Reject[]>();
  for (const reject of rejects) byProject.set(reject.row.config, [...(byProject.get(reject.row.config) ?? []), reject]);
  return [...byProject.values()]
    .map((list) => {
      const { root, config } = list[0]!.row;
      const lines = list.map(({ row, note }) => `- ${row.target}${row.kind === 'art' && row.assets.length === 1 && row.assets[0] !== row.target ? ` (asset ${row.assets[0]})` : row.kind !== 'art' ? ` (${row.kind})` : ''}: ${note}`);
      return [
        `I rejected this art in review. Project: ${root} (config: ${config}).`,
        '',
        ...lines,
        '',
        'For each target: use `ukiyo edit <target> "<change>"` for a small change, or `ukiyo redo <target>` for new art. An effect or a tileset takes no edit: change its manifest entry and run `ukiyo gen --force <target>`. Then run `ukiyo cut <target>`, `ukiyo final <target>` and `ukiyo proof <target>`, and send the proof in chat. Do not approve it for me.',
      ].join('\n');
    })
    .join('\n\n---\n\n');
}

/** The Review view: one item at a time, with approve and reject. A proof in chat sets the same status. */
export function Review({ store, onSetup }: { store: Store; onSetup: () => void }) {
  const [status, setStatus] = useState<Status>('pending');
  const [loaded, setRows] = useState<Row[]>();
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const scope = useScope();
  const [notReady, setNotReady] = useState(0);
  const [selected, setSelected] = useState<string>();
  const [error, setError] = useState<string>();
  const [note, setNote] = useState('');
  const [rejecting, setRejecting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [rejects, setRejects] = useState<Reject[]>([]);
  const [copied, setCopied] = useState(false);
  const titles = useSessionTitles(store);
  const active = useActive();
  const [approved, setApproved] = useState<string | null>(null);
  const noteBox = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLDivElement>(null);

  // The list is read again when the art of a project changes: a snapshot has a new time then.
  const stamp = store.workspaces.map((w) => `${w.config}@${w.snapshot?.at ?? ''}`).join('|');
  const loads = useRef(0);
  const load = useCallback(async () => {
    const mine = (loads.current += 1);
    const found: Row[] = [];
    let waiting = 0;
    for (const workspace of store.workspaces) {
      if (!workspace.snapshot) continue;
      const result = await call<{ items: ReviewItem[]; notReady: string[] }>('review.items', { config: workspace.config, status });
      waiting += result.notReady.length;
      for (const item of result.items) found.push({ ...item, config: workspace.config, project: nameOf(workspace), root: workspace.snapshot.root, key: keyOf(workspace.config, item) });
    }
    // A newer load started, so this result is out of date.
    if (mine !== loads.current) return;
    setRows(found);
    setNotReady(waiting);
  }, [stamp, status]);
  // A view that is not shown does not read the list. It reads it when it shows again, with the old list in place.
  useEffect(() => {
    if (!active) return undefined;
    let live = true;
    load().catch((failure) => live && setError(errorText(failure)));
    return () => void (live = false);
  }, [load, active]);

  // One section for each app of each project. The list has the order of the sections.
  const groups = useMemo(() => {
    const out: { project: string; rows: Row[] }[] = [];
    for (const workspace of store.workspaces) {
      const mine = (loaded ?? []).filter((item) => item.config === workspace.config && inScope(scope, workspace, item.group));
      const times = new Map((workspace.snapshot?.targets ?? []).map((t) => [t.target, t.generatedAt]));
      for (const section of inSections(workspace, mine, (item) => item.group, scope.sort, (item) => times.get(item.target))) out.push({ project: section.label ? `${projectName(workspace)} · ${section.label}` : projectName(workspace), rows: section.rows });
    }
    return out;
  }, [loaded, scope, stamp]);
  // In a section, the items of one atlas group are together. The group with the newest item is first.
  const sections = useMemo(
    () =>
      groups.map((group) => {
        const by = new Map<string, Row[]>();
        for (const item of group.rows) {
          const list = by.get(item.group ?? '');
          if (list) list.push(item);
          else by.set(item.group ?? '', [item]);
        }
        return { project: group.project, count: group.rows.length, categories: [...by].map(([name, items]) => ({ name, key: `${group.project}|${name}`, rows: items })) };
      }),
    [groups],
  );
  // The list that the arrow keys move in: the items of the open atlas groups, in the order on screen.
  const rows = useMemo(() => (loaded ? sections.flatMap((section) => section.categories.flatMap((c) => (closed.has(c.key) ? [] : c.rows))) : undefined), [loaded, sections, closed]);
  const index = rows?.findIndex((row) => row.key === selected) ?? -1;
  const row = rows?.[index] ?? rows?.[0];
  useEffect(() => {
    if (rows?.length && !rows.some((r) => r.key === selected)) setSelected(rows[0]!.key);
  }, [rows, selected]);
  useEffect(() => {
    setNote('');
    setRejecting(false);
    setError(undefined);
    list.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' });
  }, [row?.key]);

  // The approved art that the candidate would replace.
  useEffect(() => {
    let live = true;
    setApproved(null);
    // The frames of an effect are one item, and no single frame stands for its approved clip.
    if (row?.kind === 'art' && row.assets.length === 1) {
      call<TargetDetail>('target.detail', { config: row.config, target: row.target }).then((detail) => live && setApproved(detail.assets.find((a) => a.name === row.assets[0])?.approved ?? null), () => undefined);
    }
    return () => void (live = false);
  }, [row?.key]);

  const move = useCallback(
    (step: number) => {
      if (!rows?.length) return;
      const next = rows[Math.min(rows.length - 1, Math.max(0, (index < 0 ? 0 : index) + step))];
      if (next) setSelected(next.key);
    },
    [rows, index],
  );

  const apply = useCallback(
    async (to: 'approved' | 'rejected' | 'pending', why?: string) => {
      if (!row || busy) return;
      if (to === 'rejected' && !why?.trim()) {
        setRejecting(true);
        setTimeout(() => noteBox.current?.focus(), 0);
        return;
      }
      setBusy(true);
      setError(undefined);
      const base = { config: row.config, target: row.target, status: to, ...(why?.trim() ? { note: why.trim() } : {}) };
      try {
        if (row.kind === 'lights') for (const asset of row.assets) await call('review.lights', { ...base, asset });
        else if (row.kind === 'wind') for (const asset of row.assets) await call('review.effects', { ...base, asset });
        else {
          // A tileset is reviewed whole. A split with only its part plan open has no asset to set.
          if (row.kind === 'tiles') await call('review.assets', base);
          else if (row.assets.length) await call('review.assets', { ...base, assets: row.assets });
          if (row.plan) await call('review.plan', base);
        }
        if (to === 'rejected') setRejects((before) => [...before.filter((r) => r.row.key !== row.key), { row, note: why!.trim() }]);
        else setRejects((before) => before.filter((r) => r.row.key !== row.key));
        setCopied(false);
        // Remove the item from the list and select the next one.
        loads.current += 1; // a load in progress still contains the item
        const after = rows![index + 1] ?? rows![index - 1];
        setRows((before) => before?.filter((r) => r.key !== row.key));
        setSelected(after?.key);
        void store.refresh(row.config);
      } catch (failure) {
        setError(errorText(failure));
      } finally {
        setBusy(false);
      }
    },
    [row, rows, index, busy, store],
  );

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const typing = event.target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName);
      if (typing || event.metaKey || event.ctrlKey || event.altKey) return;
      // A held key can move in the list. It must not approve or reject the next item.
      const decide = (to: 'approved' | 'rejected') => (event.repeat ? undefined : void apply(to));
      const run: Record<string, () => void> = { ArrowDown: () => move(1), ArrowUp: () => move(-1), j: () => move(1), k: () => move(-1), a: () => decide('approved'), r: () => decide('rejected') };
      const action = run[event.key];
      if (action) {
        event.preventDefault();
        action();
      }
    };
    if (!active) return undefined;
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [move, apply, status, active]);



  if (store.workspaces.length === 0) {
    return (
      <Empty title="No project yet" action={<Button variant="primary" onClick={onSetup}>Add a project</Button>}>
        This view lists art that is pending review.
      </Empty>
    );
  }
  const visual = row && row.kind !== 'lights' && row.kind !== 'wind';
  // The sessions that queued the rejected targets. A target that no session queued has none.
  const sessions = [...new Set(rejects.flatMap(({ row: rejected }) => sessionOf(store, rejected.config, rejected.target) ?? []))].slice(0, 3);
  return (
    <div className="flex h-full">
      <div className="flex w-[340px] shrink-0 flex-col border-r border-line">
        <div className="flex items-center gap-1 border-b border-line px-3 py-2.5" role="tablist" aria-label="Status">
          {(['pending', 'rejected'] as const).map((value) => (
            <button key={value} type="button" role="tab" aria-selected={status === value} onClick={() => (setRows(undefined), setStatus(value))} className={cx('no-drag h-6 rounded-full px-2.5 text-[12px] font-medium', status === value ? 'bg-accent text-white' : 'bg-raised text-muted hover:text-text')}>
              {value === 'pending' ? 'To review' : 'Rejected'}
            </button>
          ))}
          <span className="flex-1" />
          <span className="text-[11.5px] text-muted">{rows ? plural(rows.length, 'item') : ''}</span>
        </div>
        {rejects.length > 0 && (
          <div className="border-b border-line p-2">
            <Banner
              tone="accent"
              action={
                <Button
                  size="sm"
                  icon={copied ? <Check size={13} /> : <ClipboardCopy size={13} />}
                  onClick={() => void call('app.copy', { text: promptFor(rejects) }).then(() => setCopied(true))}
                >
                  {copied ? 'Copied' : 'Copy prompt'}
                </Button>
              }
            >
              {plural(rejects.length, 'reject')} in this pass. Paste the prompt into the agent session.
            </Banner>
            {sessions.map((session) => (
              <button key={session} type="button" className="no-drag mt-1.5 flex w-full items-center gap-1.5 rounded-md px-2 py-1 text-left text-[12px] text-muted hover:bg-raised hover:text-accent-text" onClick={() => void call('app.openSession', { session })}>
                <ExternalLink size={12} className="shrink-0" />
                <span className="truncate">Open the session {titles[session] ? `“${titles[session]}”` : 'that queued this art'}</span>
              </button>
            ))}
          </div>
        )}
        <div ref={list} className="min-h-0 flex-1 overflow-auto" role="listbox" aria-label="Review items">
          {!rows ? (
            <div className="p-4 text-[12.5px] text-muted">Reading the reviews…</div>
          ) : rows.length === 0 ? (
            <div className="p-4 text-[12.5px] text-muted">{status === 'pending' ? 'No art waits for review.' : 'No art is rejected.'}</div>
          ) : (
            sections.map((group) => (
              <div key={group.project}>
                <div className="sticky top-0 z-10 border-b border-line bg-surface px-3 py-1 text-[10.5px] font-semibold tracking-[0.09em] text-muted uppercase">
                  {group.project} · {group.count}
                </div>
                {group.categories.map((part) => (
                  <div key={part.key}>
                    <button
                      type="button"
                      aria-expanded={!closed.has(part.key)}
                      onClick={() => setClosed((before) => (before.has(part.key) ? new Set([...before].filter((k) => k !== part.key)) : new Set([...before, part.key])))}
                      className="no-drag flex h-7 w-full items-center gap-1.5 border-b border-line/60 bg-raised/40 px-3 text-left text-[11.5px] font-medium text-muted hover:text-text"
                    >
                      <ChevronRight size={12} className={cx('shrink-0 transition-transform', !closed.has(part.key) && 'rotate-90')} />
                      <span className="min-w-0 flex-1 truncate font-mono">{part.name || 'no group'}</span>
                      <span className="tabular-nums">{part.rows.length}</span>
                    </button>
                    {!closed.has(part.key) &&
                      part.rows.map((item) => (
                  <div key={item.key} role="option" aria-selected={item.key === row?.key} onClick={() => setSelected(item.key)} className={cx('flex h-12 items-center gap-2.5 border-b border-line/60 px-3', item.key === row?.key ? 'bg-accent/15' : 'hover:bg-raised/60')}>
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-md bg-raised">
                      {item.files[0] && <img src={fileUrl(item.files[0].file, item.files[0].at)} alt="" loading="lazy" decoding="async" className="max-h-full max-w-full object-contain" />}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-mono text-[12px]">{item.kind === 'art' && item.assets.length === 1 && item.assets[0] !== item.target ? `${item.target}/${item.assets[0]}` : item.target}</div>
                      <div className="truncate text-[11px] text-muted">
                        {KIND[item.kind].label}
                        {item.kind !== 'art' && item.assets.length > 0 ? ` · ${plural(item.assets.length, 'asset')}` : ''}
                        {item.plan ? ' · part plan' : ''}
                      </div>
                    </div>
                  </div>
                      ))}
                  </div>
                ))}
              </div>
            ))
          )}
        </div>
        <div className="border-t border-line px-3 py-1.5 text-[11.5px] text-muted">
          {notReady > 0 ? `${plural(notReady, 'more asset')} have no final yet · ` : ''}↑ ↓ move · A approve · R reject
        </div>
      </div>

      <div className="flex min-w-0 flex-1 flex-col">
        {!row ? (
          <Empty icon={<ListChecks size={28} />} title={status === 'pending' ? 'Nothing to review' : 'Nothing is rejected'}>
            {status === 'pending' ? 'New art appears here after cut and final. An agent can also send a proof in chat. Both set the same review status.' : 'Rejected art stays here until new art replaces it.'}
          </Empty>
        ) : (
          <>
            <div className="flex items-center gap-2 border-b border-line px-4 py-2.5">
              <div className="min-w-0 flex-1">
                <div className="selectable truncate font-mono text-[14px] font-medium">{row.kind === 'art' && row.assets.length === 1 && row.assets[0] !== row.target ? `${row.target}/${row.assets[0]}` : row.target}</div>
                <div className="mt-0.5 flex items-center gap-2 text-[12px] text-muted">
                  <Chip tone={tone[row.status] ?? 'muted'}>{row.status}</Chip>
                  <Hint text={KIND[row.kind].hint}>
                    <span>{KIND[row.kind].label}</span>
                  </Hint>
                  <span>·</span>
                  <span>
                    {row.project} · {row.group ?? 'no group'} · {row.compose}
                  </span>
                </div>
              </div>
              <span className="text-[12px] text-muted tabular-nums">
                {index + 1 || 1} of {rows!.length}
              </span>
            </div>
            <div className="flex min-h-0 flex-1">
              <div className="min-w-0 flex-1">
                <Stage key={`${row.config}:${row.target}`} config={row.config} target={row.target} version={row.sha} frame={(row.kind === 'art' || !visual) && row.assets.length === 1 ? row.assets[0] : undefined} moving={row.kind === 'wind'} />
              </div>
              {(approved || row.files.length > 1 || !visual) && (
                <div className="w-56 shrink-0 overflow-auto border-l border-line p-3">
                  {!visual && <div className="mb-3 text-[12px] text-muted">{row.kind === 'lights' ? 'This review is about the light points of the asset. The Stage draws a glow at each point. Set Bounds on to see the size of each point.' : 'This review is about the wind and light effects of the asset. The Stage shows the split of the asset with its rest motion, and the light points. An asset with no split does not move.'}</div>}
                  {approved && (
                    <figure className="m-0 mb-3">
                      <figcaption className="mb-1 text-[10.5px] font-semibold tracking-[0.09em] text-muted uppercase">Approved now</figcaption>
                      <img src={fileUrl(approved, row.sha)} alt="The approved art" className="max-h-40 w-full rounded-md border border-line bg-raised object-contain" />
                    </figure>
                  )}
                  {row.files.length > 1 && (
                    <>
                      <div className="mb-1 text-[10.5px] font-semibold tracking-[0.09em] text-muted uppercase">Assets ({row.files.length})</div>
                      <div className="grid grid-cols-2 gap-1.5">
                        {row.files.slice(0, 24).map((file) => (
                          <figure key={file.asset} className="m-0">
                            <img src={fileUrl(file.file, file.at)} alt={file.asset} loading="lazy" className="h-20 w-full rounded-md border border-line bg-raised object-contain" />
                            <figcaption className={cx('truncate text-center text-[10.5px]', row.assets.includes(file.asset) ? 'text-text' : 'text-muted')}>{file.asset}</figcaption>
                          </figure>
                        ))}
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
            <div className="shrink-0 border-t border-line bg-surface px-4 py-3">
              {error && (
                <div className="mb-2">
                  <Banner tone="rejected">{error}</Banner>
                </div>
              )}
              {row.note && !rejecting && <div className="selectable mb-2 text-[12.5px] text-muted">Note: {row.note}</div>}
              {rejecting && (
                <textarea
                  ref={noteBox}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  onKeyDown={(e) => {
                    // Enter also confirms the text of an input method. Do not send the note on that Enter.
                    if (e.nativeEvent.isComposing) return;
                    if (e.key === 'Enter' && (e.metaKey || !e.shiftKey)) (e.preventDefault(), void apply('rejected', note));
                    if (e.key === 'Escape') (setRejecting(false), noteBox.current?.blur());
                  }}
                  rows={2}
                  placeholder="Why, or what to change. The agent reads this note."
                  className="no-drag mb-2 w-full resize-none rounded-[8px] border border-line bg-bg px-3 py-2 text-[13px] outline-none focus:border-accent-text"
                />
              )}
              <div className="flex items-center gap-2">
                <Button variant="primary" disabled={busy} icon={<Check size={14} />} onClick={() => void apply('approved')}>
                  Approve <Mono className="ml-1 text-[11px] opacity-70">A</Mono>
                </Button>
                {rejecting ? (
                  <Button disabled={busy || !note.trim()} icon={<X size={14} />} onClick={() => void apply('rejected', note)}>
                    Reject with this note <Mono className="ml-1 text-[11px] opacity-70">↵</Mono>
                  </Button>
                ) : (
                  status === 'pending' && (
                    <Button disabled={busy} icon={<X size={14} />} onClick={() => void apply('rejected')}>
                      Reject <Mono className="ml-1 text-[11px] opacity-70">R</Mono>
                    </Button>
                  )
                )}
                {status === 'rejected' && !rejecting && (
                  <Button variant="ghost" disabled={busy} icon={<RotateCcw size={13} />} onClick={() => void apply('pending')}>
                    Back to pending
                  </Button>
                )}
                <span className="flex-1" />
                <span className="text-[11.5px] text-muted">A reject needs a note. A proof in chat sets the same status.</span>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
