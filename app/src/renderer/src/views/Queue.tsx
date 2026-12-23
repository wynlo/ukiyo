import * as Dialog from '@radix-ui/react-dialog';
import { ArrowDown, ArrowUp, ChevronRight, ExternalLink, FileText, Hourglass, ListPlus, RotateCcw, Scissors, Trash2 } from 'lucide-react';
import type { QueueSnapshot, TargetDetail, TargetRow } from '@core/bridge/snapshot';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Banner, Button, Card, Chip, cx, Empty, Hint, IconButton, Mono, type Tone } from '../components/ui';
import { call, errorText, fileUrl, type QueueEntry } from '../lib/api';
import { ago, clock, plural, shortPath } from '../lib/format';
import { sessionId, SessionTitles, useSessionTitle, useSessionTitles } from '../lib/sessions';
import { appLabel, inScope, useScope } from '../lib/apps';
import type { Store, Workspace } from '../lib/store';

type Shown = { label: string; tone: Tone; pulse?: boolean };

/** The status label of an entry. A blocked entry is `queued` in the file, but it waits for an input, not for the quota. */
function shown(entry: QueueEntry): Shown {
  if (entry.status === 'queued' && entry.blocked) return { label: 'blocked', tone: 'blocked' };
  if (entry.status === 'running') return { label: 'running', tone: 'accent', pulse: true };
  if (entry.status === 'queued') return { label: 'queued', tone: 'muted' };
  if (entry.status === 'done') return { label: 'done', tone: 'approved' };
  if (entry.status === 'stale') return { label: 'stale', tone: 'pending' };
  return { label: entry.status, tone: 'rejected' };
}

/** One sentence about the state of an entry and the next step. */
function detail(entry: QueueEntry): string {
  if (entry.status === 'queued' && entry.blocked) return `Waits for an input: ${entry.blocked}`;
  if (entry.status === 'failed') return `Failed after ${plural(entry.attempts, 'attempt')}: ${entry.error ?? 'no reason given'}`;
  if (entry.status === 'refused') return `Refused: ${entry.error ?? ''}`;
  if (entry.status === 'stale') return `The manifest changed: ${entry.error ?? ''}. Retry it or remove it.`;
  if (entry.status === 'done') return entry.note ?? `Done ${ago(entry.finishedAt)}. The art waits for cut, final and review.`;
  if (entry.status === 'running') return `Started ${ago(entry.startedAt)}`;
  return `Added ${ago(entry.addedAt)}`;
}

const time = (iso: string | undefined): string | undefined => (iso ? `${new Date(iso).toLocaleString()} (${ago(iso)})` : undefined);

/** The reference options of an entry, as the flags of `ukiyo queue add`. */
function refsText(refs: QueueEntry['options']['refs']): string | undefined {
  if (!refs) return undefined;
  const parts = [refs.none && 'none', refs.only?.length && `only ${refs.only.join(', ')}`, refs.add?.length && `add ${refs.add.join(', ')}`, refs.max !== undefined && `max ${refs.max}`, refs.pending && 'pending'];
  return parts.filter(Boolean).join(' · ') || undefined;
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  if (children === undefined || children === null || children === '') return null;
  return (
    <>
      <dt className="text-muted">{label}</dt>
      <dd className="selectable min-w-0 break-words">{children}</dd>
    </>
  );
}

/** All fields of an entry, and the manifest entry of its target. */
function Details({ entry, config, row }: { entry: QueueEntry; config: string; row?: TargetRow }) {
  const [detail, setDetail] = useState<TargetDetail>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let live = true;
    call<TargetDetail>('target.detail', { config, target: entry.target }).then(
      (value) => live && setDetail(value),
      (failure) => live && setError(errorText(failure)),
    );
    return () => void (live = false);
  }, [config, entry.target, entry.status]);
  const target = detail?.target as (TargetDetail['target'] & { subject?: string }) | undefined;
  return (
    <div className="flex gap-4 border-t border-line bg-bg/40 px-4 py-3 pl-[104px] text-[12.5px]">
      {row?.thumb && (
        <div className="flex h-24 w-24 shrink-0 items-center justify-center rounded-[8px] border border-line bg-raised p-1">
          <img src={fileUrl(row.thumb, row.thumbAt)} alt="" className="max-h-full max-w-full object-contain" />
        </div>
      )}
      <div className="min-w-0 flex-1">
        <dl className="grid grid-cols-[110px_1fr] gap-x-3 gap-y-1">
          <Field label="Subject">{target?.subject}</Field>
          <Field label="Target">{row ? `${row.kind} · ${row.compose}${row.view ? ` · ${row.view}` : ''}${row.group ? ` · ${row.group}` : ''}` : undefined}</Field>
          <Field label="Art now">{row ? (row.status.raw === 'done' ? `Generated ${row.generatedAt ? ago(new Date(row.generatedAt).toISOString()) : ''}` : 'No generated image') : undefined}</Field>
          <Field label="Asset">{entry.asset}</Field>
          <Field label="Instruction">{entry.instruction}</Field>
          <Field label="Options">{[entry.options.force && 'force', entry.priority !== 0 && `priority ${entry.priority}`].filter(Boolean).join(' · ')}</Field>
          <Field label="References">{refsText(entry.options.refs)}</Field>
          <Field label="Waits for">{entry.status === 'queued' ? entry.blocked : undefined}</Field>
          <Field label="Added">{`${time(entry.addedAt)} by ${entry.addedBy}`}</Field>
          <Field label="Started">{time(entry.startedAt)}</Field>
          <Field label="Finished">{time(entry.finishedAt)}</Field>
          <Field label="Attempts">{entry.attempts > 0 ? String(entry.attempts) : undefined}</Field>
          <Field label="Error">{entry.error && <span className="whitespace-pre-wrap text-rejected">{entry.error}</span>}</Field>
          <Field label="Note">{entry.note}</Field>
          <Field label="Manifest">{entry.manifestChanged ? 'The manifest entry changed after the entry was added.' : undefined}</Field>
          <Field label="Files">{entry.result?.length ? <Mono className="whitespace-pre-wrap">{entry.result.join('\n')}</Mono> : undefined}</Field>
          <Field label="Config">{entry.config && <Mono>{entry.config}</Mono>}</Field>
          <Field label="Entry id">
            <Mono>{entry.id}</Mono>
          </Field>
        </dl>
        {error && <div className="mt-2 text-rejected">The target cannot be read: {error}</div>}
        {target && (
          <details className="mt-2">
            <summary className="cursor-default text-muted hover:text-text">Manifest entry</summary>
            <pre className="selectable mt-1 max-h-64 overflow-auto rounded-[8px] border border-line bg-bg p-2 font-mono text-[11.5px] whitespace-pre-wrap text-muted">{JSON.stringify(target, null, 2)}</pre>
          </details>
        )}
      </div>
    </div>
  );
}

/** A `gen`, `animate` or `edit` command that a session runs with no queue entry. The app cannot stop it or move it. */
function DirectRow({ run }: { run: QueueSnapshot['direct'][number] }) {
  const session = sessionId(run.session);
  const title = useSessionTitle(session);
  const by = run.by ?? 'a terminal';
  return (
    <div className="flex cursor-default items-center gap-3 px-4 py-2.5">
      <div className="flex w-[76px] shrink-0 items-center">
        <Chip tone="accent" pulse>
          running
        </Chip>
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2 pl-[21px]">
          <Mono className="text-muted">{run.command}</Mono>
          <Mono className="truncate text-[13px]">{run.targets.join(', ') || 'all targets'}</Mono>
          {run.asset && <Mono className="text-muted">{run.asset}</Mono>}
        </div>
        <div className="selectable truncate pl-[21px] text-[12.5px] text-muted">
          Runs outside the queue · started {ago(run.startedAt)}
          {run.current && run.targets.length !== 1 ? ` · now ${run.current}` : ''}
        </div>
      </div>
      <div className="w-56 shrink-0 truncate text-right text-[12.5px] text-muted">
        {session ? (
          <Hint text={`Open the Claude session${title ? ` “${title}”` : ''}.`}>
            <button type="button" className="no-drag inline-flex max-w-full items-center gap-1 truncate rounded hover:text-accent-text" onClick={() => void call('app.openSession', { session })}>
              <span className="truncate">{title ?? by}</span>
              <ExternalLink size={12} className="shrink-0" />
            </button>
          </Hint>
        ) : (
          by
        )}
      </div>
      <div className="w-[116px] shrink-0" />
    </div>
  );
}

function Row({ entry, config, row, first, last, act }: { entry: QueueEntry; config: string; row?: TargetRow; first: boolean; last: boolean; act: (run: () => Promise<unknown>) => void }) {
  const [expanded, setExpanded] = useState(false);
  const state = shown(entry);
  const open = entry.status === 'queued';
  const finished = !open && entry.status !== 'running';
  const session = sessionId(entry.session);
  const title = useSessionTitle(session);
  // A click that ends a text selection does not change the row.
  const toggle = () => !window.getSelection()?.toString() && setExpanded((value) => !value);
  return (
    <div>
      <div className="group flex cursor-default items-center gap-3 px-4 py-2.5 hover:bg-raised/40" onClick={toggle}>
        <div className="flex w-[76px] shrink-0 items-center">
          <Chip tone={state.tone} pulse={state.pulse}>
            {state.label}
          </Chip>
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <button
              type="button"
              className="no-drag self-center text-muted hover:text-text"
              aria-expanded={expanded}
              aria-label={expanded ? 'Hide the details' : 'Show the details'}
              onClick={(e) => (e.stopPropagation(), setExpanded(!expanded))}
            >
              <ChevronRight size={13} className={cx('transition-transform', expanded && 'rotate-90')} />
            </button>
            <Mono className="text-muted">{entry.command}</Mono>
            <Mono className="truncate text-[13px]">{entry.target}</Mono>
            {entry.asset && <Mono className="text-muted">{entry.asset}</Mono>}
            {entry.options.force && (
              <Hint text="--force: this entry replaces the art that is there now.">
                <span className="rounded bg-pending/15 px-1.5 text-[11px] font-semibold text-pending">force</span>
              </Hint>
            )}
            {entry.priority !== 0 && <span className="text-[11.5px] text-muted">priority {entry.priority}</span>}
          </div>
          <div className={cx('selectable truncate text-[12.5px]', entry.status === 'failed' || entry.status === 'refused' ? 'text-rejected' : 'text-muted')}>
            {entry.instruction ? `“${entry.instruction}” · ` : ''}
            {detail(entry)}
          </div>
        </div>
        <div className="w-56 shrink-0 truncate text-right text-[12.5px] text-muted" onClick={(e) => session && e.stopPropagation()}>
          {session ? (
            <Hint text={`Open the Claude session${title ? ` “${title}”` : ''}. Added by ${entry.addedBy}.`}>
              <button type="button" className="no-drag inline-flex max-w-full items-center gap-1 truncate rounded hover:text-accent-text" onClick={() => void call('app.openSession', { session })}>
                <span className="truncate">{title ?? entry.addedBy}</span>
                <ExternalLink size={12} className="shrink-0" />
              </button>
            </Hint>
          ) : (
            entry.addedBy
          )}
        </div>
        <div className="flex w-[116px] shrink-0 justify-end opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100" onClick={(e) => e.stopPropagation()}>
          {open && (
            <>
              <IconButton
                label="Run earlier"
                disabled={first}
                onClick={() =>
                  act(() =>
                    call('queue.priority', {
                      config,
                      id: entry.id,
                      priority: entry.priority + 1,
                    }),
                  )
                }
              >
                <ArrowUp size={15} />
              </IconButton>
              <IconButton
                label="Run later"
                disabled={last}
                onClick={() =>
                  act(() =>
                    call('queue.priority', {
                      config,
                      id: entry.id,
                      priority: entry.priority - 1,
                    }),
                  )
                }
              >
                <ArrowDown size={15} />
              </IconButton>
            </>
          )}
          {finished && entry.status !== 'done' && (
            <IconButton label="Try again" onClick={() => act(() => call('queue.retry', { config, keys: [entry.id] }))}>
              <RotateCcw size={15} />
            </IconButton>
          )}
          {entry.status !== 'running' && (
            <IconButton label="Remove from the queue" onClick={() => act(() => call('queue.remove', { config, keys: [entry.id] }))}>
              <Trash2 size={15} />
            </IconButton>
          )}
        </div>
      </div>
      {expanded && <Details entry={entry} config={config} row={row} />}
    </div>
  );
}

function AddDialog({ workspace, onClose, act }: { workspace: Workspace; onClose: () => void; act: (run: () => Promise<unknown>) => void }) {
  const configs = workspace.group.projects.filter((p) => p.ok);
  const [config, setConfig] = useState(workspace.config);
  const [target, setTarget] = useState('');
  const [force, setForce] = useState(false);
  const rows = workspace.snapshot?.targets ?? [];
  const row = rows.find((r) => r.target === target);
  const exists = row?.status.raw === 'done';
  const matches = useMemo(() => (target.length < 2 ? [] : rows.filter((r) => r.target.includes(target) && r.target !== target).slice(0, 6)), [rows, target]);
  const field = 'no-drag h-9 w-full rounded-[8px] border border-line bg-bg px-3 text-[13px] outline-none focus:border-accent-text';
  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/55" />
        <Dialog.Content className="fixed top-[18%] left-1/2 z-50 w-[480px] -translate-x-1/2 rounded-[14px] border border-line bg-surface p-5 shadow-2xl shadow-black/60">
          <Dialog.Title className="text-[16px] font-semibold">Add a generation to the queue</Dialog.Title>
          <Dialog.Description className="mt-1 text-[13px] text-muted">The entry waits in the queue until a session runs the queue and image quota is available. New art is pending until you review it.</Dialog.Description>
          <label className="mt-4 block text-[12px] font-medium text-muted">
            Target
            <input autoFocus className={cx(field, 'mt-1 font-mono')} value={target} onChange={(e) => setTarget(e.target.value.trim())} placeholder="a target name from the manifest" spellCheck={false} />
          </label>
          {matches.length > 0 && (
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {matches.map((m) => (
                <button key={m.target} type="button" className="rounded-md border border-line bg-raised px-2 py-0.5 font-mono text-[11.5px] text-muted hover:text-text" onClick={() => setTarget(m.target)}>
                  {m.target}
                </button>
              ))}
            </div>
          )}
          {configs.length > 1 && (
            <label className="mt-3 block text-[12px] font-medium text-muted">
              Style (ukiyo.json)
              <select className={cx(field, 'mt-1')} value={config} onChange={(e) => setConfig(e.target.value)}>
                {configs.map((p) => (
                  <option key={p.config} value={p.config}>
                    {p.name} · {p.config.replace(`${workspace.snapshot?.root ?? ''}/`, '')}
                  </option>
                ))}
              </select>
            </label>
          )}
          {exists && (
            <label className="mt-3 flex items-start gap-2 text-[13px]">
              <input type="checkbox" className="mt-0.5" checked={force} onChange={(e) => setForce(e.target.checked)} />
              <span>
                Replace the art of <Mono>{target}</Mono>
                <span className="block text-[12px] text-muted">This target has a generated image. A new one replaces it. Approved art keeps its approved copy.</span>
              </span>
            </label>
          )}
          {target && !row && <div className="mt-3 text-[12.5px] text-pending">No target with this name is in the manifest.</div>}
          <div className="mt-5 flex justify-end gap-2">
            <Button onClick={onClose}>Cancel</Button>
            <Button
              variant="primary"
              disabled={!row || (exists && !force)}
              onClick={() => {
                act(() =>
                  call('queue.add', {
                    config,
                    entries: [{ command: 'gen', target, force: force || undefined }],
                  }),
                );
                onClose();
              }}
            >
              Add to queue
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Section({ workspace, store, now }: { workspace: Workspace; store: Store; now: number }) {
  const [error, setError] = useState<string>();
  const [adding, setAdding] = useState(false);
  const [log, setLog] = useState<string[]>();
  const scope = useScope();
  const { snapshot, config } = workspace;
  const act = (run: () => Promise<unknown>) => {
    setError(undefined);
    run()
      .then((result: any) => {
        const refusedLine = result?.results?.find((r: { ok: boolean }) => !r.ok)?.line;
        if (refusedLine) setError(refusedLine);
      })
      .catch((failure) => setError(errorText(failure)))
      .finally(() => void store.refresh(config));
  };
  const folder = snapshot?.root.split('/').at(-1) ?? workspace.group.projects[0]?.config.split('/').at(-2) ?? 'Project';
  const name = scope.app && scope.config === config ? `${folder} · ${appLabel(workspace, scope.app)}` : folder;
  if (!snapshot) {
    return (
      <section>
        <h2 className="mb-2 text-[15px] font-semibold">{name}</h2>
        {workspace.error ? <Banner tone="rejected">This project cannot be read: {workspace.error}</Banner> : <Card className="px-4 py-6 text-[13px] text-muted">Reading the project…</Card>}
      </section>
    );
  }
  const { queue } = snapshot;
  // With an app selected, the section lists the entries of that app only.
  const groupOf = new Map(scope.app ? snapshot.targets.map((t) => [t.target, t.group]) : []);
  const rowOf = new Map(snapshot.targets.map((t) => [t.target, t]));
  const entries = scope.app ? queue.entries.filter((e) => inScope(scope, workspace, groupOf.get(e.target))) : queue.entries;
  const open = entries.filter((e) => e.status === 'queued' || e.status === 'running');
  const finished = entries.filter((e) => !open.includes(e));
  const runnable = open.some((e) => e.status === 'queued' && !e.blocked);
  const running = queue.run;
  // A direct run has no app. It shows in every scope of its project.
  const direct = queue.direct;
  const waiting = running?.state === 'waiting' && running.resumeAt && running.resumeAt > now;
  return (
    <section>
      <div className="mb-2 flex items-center gap-3">
        <h2 className="shrink-0 text-[15px] font-semibold">{name}</h2>
        <Hint text="Show the folder in the Finder">
          <button type="button" className="no-drag min-w-0 truncate text-muted hover:text-text" onClick={() => void call('app.reveal', { file: snapshot.config })}>
            <Mono className="text-[12px]">{shortPath(snapshot.root)}</Mono>
          </button>
        </Hint>
        {waiting ? (
          <Hint text="The image quota is used. The next entry starts after the reset.">
            <span>
              <Chip tone="accent">
                <Hourglass size={11} className="-ml-0.5" /> waits until {clock(running!.resumeAt!)}
              </Chip>
            </span>
          </Hint>
        ) : running || direct.length ? (
          <Chip tone="accent" pulse>
            running
          </Chip>
        ) : runnable ? (
          <Hint text="An agent session starts the queue. The app does not start it.">
            <span>
              <Chip tone="muted">not started</Chip>
            </span>
          </Hint>
        ) : null}
        <span className="shrink-0 text-[12.5px] text-muted">
          {plural(open.length, 'entry', 'entries')} open
          {direct.length > 0 && ` · ${direct.length} outside the queue`}
          {snapshot.counts.pending > 0 && ` · ${snapshot.counts.pending} to review`}
        </span>
        <div className="flex-1" />
        <IconButton
          label="Show the queue log"
          onClick={() =>
            log
              ? setLog(undefined)
              : void call<{ lines: string[] }>('queue.log', {
                  config,
                  lines: 60,
                }).then(
                  (r) => setLog(r.lines),
                  (failure) => setError(errorText(failure)),
                )
          }
        >
          <FileText size={15} />
        </IconButton>
        <Button size="sm" icon={<ListPlus size={14} />} onClick={() => setAdding(true)}>
          Add
        </Button>
      </div>
      {error && (
        <div className="mb-2">
          <Banner tone="rejected">{error}</Banner>
        </div>
      )}
      {queue.needsCut.length > 0 && (
        <div className="mb-2">
          <Banner
            tone="accent"
            action={
              <Button
                size="sm"
                icon={<Scissors size={13} />}
                onClick={() =>
                  act(() =>
                    call('job.start', {
                      config,
                      command: 'cut',
                      args: queue.needsCut,
                    }),
                  )
                }
              >
                Cut {queue.needsCut.length === 1 ? 'it' : 'them'}
              </Button>
            }
          >
            New art is not cut yet: <Mono>{queue.needsCut.join(', ')}</Mono>
          </Banner>
        </div>
      )}
      <Card className="divide-y divide-line overflow-hidden">
        {direct.map((run) => (
          <DirectRow key={run.pid} run={run} />
        ))}
        {open.length === 0 && finished.length === 0 && direct.length === 0 && <div className="px-4 py-5 text-[13px] text-muted">The queue is empty. Add a generation here, or run `ukiyo queue add` in a terminal or an agent session.</div>}
        {open.map((entry, i) => (
          <Row key={entry.id} entry={entry} config={config} row={rowOf.get(entry.target)} first={i === 0 || entry.status === 'running'} last={i === open.length - 1} act={act} />
        ))}
        {finished.length > 0 && (
          <details className="group/done">
            <summary className="flex cursor-default list-none items-center gap-2 px-4 py-2 text-[12.5px] text-muted hover:text-text">
              <span className="transition-transform group-open/done:rotate-90">›</span>
              {plural(finished.length, 'finished entry', 'finished entries')}
              <span className="flex-1" />
              <button type="button" className="no-drag rounded px-1.5 hover:text-text" onClick={(e) => (e.preventDefault(), act(() => call('queue.remove', { config, done: true })))}>
                Clear
              </button>
            </summary>
            <div className="divide-y divide-line border-t border-line">
              {finished.map((entry) => (
                <Row key={entry.id} entry={entry} config={config} row={rowOf.get(entry.target)} first last act={act} />
              ))}
            </div>
          </details>
        )}
      </Card>
      {log && (
        <Card className="mt-2 max-h-56 overflow-auto p-3">
          {log.length ? (
            log.map((line, i) => (
              <div key={i} className="selectable font-mono text-[11.5px] whitespace-pre-wrap text-muted">
                {line}
              </div>
            ))
          ) : (
            <div className="text-[12.5px] text-muted">The queue has no log yet.</div>
          )}
        </Card>
      )}
      {adding && <AddDialog workspace={workspace} onClose={() => setAdding(false)} act={act} />}
    </section>
  );
}

/** The home view: running entries, entries that wait for the quota, and entries that need a user action. */
export function Queue({ store, now, onSetup }: { store: Store; now: number; onSetup: () => void }) {
  const titles = useSessionTitles(store);
  const scope = useScope();
  if (store.workspaces.length === 0) {
    return (
      <Empty
        title="No project yet"
        action={
          <Button variant="primary" onClick={onSetup}>
            Add a project
          </Button>
        }
      >
        This view lists the queue of each project. Add a folder that contains a ukiyo.json file.
      </Empty>
    );
  }
  return (
    <SessionTitles.Provider value={titles}>
      <div className="h-full overflow-auto">
        <div className="mx-auto flex max-w-5xl flex-col gap-8 px-8 py-7">
          {store.workspaces
            .filter((w) => !scope.config || w.config === scope.config)
            .map((workspace) => (
              <Section key={workspace.config} workspace={workspace} store={store} now={now} />
            ))}
        </div>
      </div>
    </SessionTitles.Provider>
  );
}
