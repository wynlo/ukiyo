import * as Dialog from '@radix-ui/react-dialog';
import { FolderOpen, Images, Search, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { TargetDetail, TargetRow } from '@core/bridge/snapshot';
import { Banner, Button, Chip, cx, Empty, Hint, IconButton, Mono, type Tone } from '../components/ui';
import { call, errorText, fileUrl } from '../lib/api';
import type { Jobs } from '../lib/jobs';
import type { Store, Workspace } from '../lib/store';
import { useActive } from '../lib/active';
import { inScope, inSections, inUse, sectionTitle, useScope, type Listed } from '../lib/apps';

// ---- next step of a target ----

type Need = 'generate' | 'cut' | 'final' | 'review' | 'rejected' | 'pack' | 'done';
const NEEDS: { id: Need | 'all'; label: string; hint: string }[] = [
  { id: 'all', label: 'All', hint: 'Every target of the manifest' },
  { id: 'generate', label: 'To generate', hint: 'No image yet' },
  { id: 'cut', label: 'To cut', hint: 'An image exists, and it is not cut into assets' },
  { id: 'final', label: 'To finalise', hint: 'Cut, and not exported at final size' },
  { id: 'review', label: 'To review', hint: 'Assets that wait for approve or reject' },
  { id: 'rejected', label: 'Rejected', hint: 'Assets that were rejected and need new art' },
  { id: 'pack', label: 'To pack', hint: 'Approved art that is not in an atlas, or changed after the last pack' },
  { id: 'done', label: 'Done', hint: 'Approved and packed' },
];

export function needOf({ status }: TargetRow): Need {
  if (status.review.rejected > 0) return 'rejected';
  if (status.raw === 'missing' && status.cut === 'missing' && status.final === 'missing') return 'generate';
  if (status.cut !== 'done' && status.final !== 'done') return 'cut';
  if (status.final !== 'done') return 'final';
  if (status.review.pending > 0 || (status.plan && status.plan !== 'approved')) return 'review';
  if (status.packed !== 'done' || status.stale.length > 0) return 'pack';
  return 'done';
}

export const needTone: Record<Need, Tone> = { generate: 'muted', cut: 'accent', final: 'accent', review: 'pending', rejected: 'rejected', pack: 'accent', done: 'approved' };
export const needLabel: Record<Need, string> = { generate: 'no image', cut: 'to cut', final: 'to finalise', review: 'to review', rejected: 'rejected', pack: 'to pack', done: 'done' };

/** The `ukiyo.json` of a group that fits a target: the one whose folder name is in the target or its group. */
function configFor(workspace: Workspace, row: Pick<TargetRow, 'target' | 'group'>): string {
  const fit = workspace.group.projects.find((p) => {
    const folder = p.config.split('/').at(-2) ?? '';
    return p.ok && folder.length > 3 && p.config !== workspace.config && (row.target.includes(folder) || (row.group ?? '').includes(folder));
  });
  return fit?.config ?? workspace.config;
}

// ---- the list ----

const ROW = 44;

/** `filter` identifies the search text and the filters. The list scrolls to the top when it changes, and keeps its position when only the rows refresh. */
export type Picked = { config: string; target: string };
const keyOf = (config: string, target: string): string => `${config}|${target}`;

/**
 * The targets of each workspace in `listed`, in one list.
 * `filter` identifies the search text and the filters. The list scrolls to the top when it changes, and keeps its position when only the rows refresh.
 */
export function List({ listed, selected: picked, onSelect, filter }: { listed: Listed<TargetRow>[]; selected?: Picked; onSelect: (picked: Picked) => void; filter: string }) {
  const { sort } = useScope();
  const selected = picked ? keyOf(picked.config, picked.target) : undefined;
  type Line = { key: string; config: string; row: TargetRow };
  // One line for each section title and each row. A list with one section has no title.
  const { rows, lines, lineOf } = useMemo(() => {
    const many = listed.length > 1;
    const sections = listed.flatMap(({ workspace, rows }) => inSections(workspace, rows, (row) => row.group, sort, (row) => row.generatedAt).map((section) => ({ workspace, title: sectionTitle(workspace, section.label, many), rows: section.rows })));
    const titled = sections.length > 1;
    const rows: Line[] = [];
    const lines: ({ title: string; count: number } | Line)[] = [];
    const lineOf = new Map<string, number>();
    for (const section of sections) {
      if (titled) lines.push({ title: section.title, count: section.rows.length });
      for (const row of section.rows) {
        const line = { key: keyOf(section.workspace.config, row.target), config: section.workspace.config, row };
        lineOf.set(line.key, lines.length);
        lines.push(line);
        rows.push(line);
      }
    }
    return { rows, lines, lineOf };
  }, [listed, sort]);
  const box = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(0);
  const [height, setHeight] = useState(600);
  useEffect(() => {
    const el = box.current!;
    const measure = () => setHeight(el.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  // A new filter starts at the top.
  useEffect(() => {
    box.current?.scrollTo({ top: 0 });
  }, [filter]);
  // Render only the rows in view. A manifest can have thousands of targets.
  const first = Math.max(0, Math.floor(top / ROW) - 6);
  const last = Math.min(lines.length, Math.ceil((top + height) / ROW) + 6);
  const move = (step: number) => {
    const index = Math.min(rows.length - 1, Math.max(0, rows.findIndex((r) => r.key === selected) + step));
    const line = rows[index];
    if (!line) return;
    onSelect({ config: line.config, target: line.row.target });
    const y = (lineOf.get(line.key) ?? index) * ROW;
    if (y < top) box.current?.scrollTo({ top: y });
    else if (y + ROW > top + height) box.current?.scrollTo({ top: y + ROW - height });
  };
  return (
    <div
      ref={box}
      tabIndex={0}
      role="listbox"
      aria-label="Targets"
      className="h-full overflow-auto outline-none"
      onScroll={(e) => setTop(e.currentTarget.scrollTop)}
      onKeyDown={(e) => {
        if (e.key === 'ArrowDown') (e.preventDefault(), move(1));
        if (e.key === 'ArrowUp') (e.preventDefault(), move(-1));
      }}
    >
      <div style={{ height: lines.length * ROW, position: 'relative' }}>
        {lines.slice(first, last).map((line, i) => {
          if ('title' in line) {
            return (
              <div key={`title ${line.title}`} style={{ position: 'absolute', top: (first + i) * ROW, height: ROW, left: 0, right: 0 }} className="flex items-end border-b border-line bg-surface px-4 pb-1.5 text-[10.5px] font-semibold tracking-[0.09em] text-muted uppercase">
                {line.title} · {line.count}
              </div>
            );
          }
          const row = line.row;
          const need = needOf(row);
          return (
            <div
              key={line.key}
              role="option"
              aria-selected={line.key === selected}
              onClick={() => onSelect({ config: line.config, target: row.target })}
              style={{ position: 'absolute', top: (first + i) * ROW, height: ROW, left: 0, right: 0 }}
              className={cx('flex items-center gap-3 border-b border-line/60 px-4', line.key === selected ? 'bg-accent/15' : 'hover:bg-raised/60')}
            >
              <div className="flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-md bg-raised">
                {row.thumb ? <img src={fileUrl(row.thumb, row.thumbAt)} alt="" loading="lazy" decoding="async" className="max-h-full max-w-full object-contain" /> : <Images size={14} className="text-muted/50" />}
              </div>
              <div className="min-w-0 flex-1">
                <div className="truncate font-mono text-[12.5px]">{row.target}</div>
                <div className="truncate text-[11.5px] text-muted">
                  {row.group ?? 'no group'} · {row.compose}
                </div>
              </div>
              <Chip tone={needTone[need]}>{needLabel[need]}</Chip>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---- the detail ----

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex gap-3 py-1 text-[12.5px]">
      <div className="w-24 shrink-0 text-muted">{label}</div>
      <div className="selectable min-w-0 flex-1">{children}</div>
    </div>
  );
}

function Picture({ file, at, label, tall }: { file: string; at?: number; label: string; tall?: boolean }) {
  return (
    <figure className="m-0">
      <button type="button" className="no-drag block w-full overflow-hidden rounded-[10px] border border-line bg-[repeating-conic-gradient(#1f2126_0_25%,#17181c_0_50%)] bg-[length:16px_16px]" onDoubleClick={() => void call('app.reveal', { file })} title="Double-click shows the file in the Finder">
        <img src={fileUrl(file, at)} alt={label} className={cx('mx-auto block w-auto max-w-full object-contain', tall ? 'max-h-72' : 'max-h-36')} />
      </button>
      <figcaption className="mt-1 truncate text-center text-[11.5px] text-muted">{label}</figcaption>
    </figure>
  );
}

type Ask = { title: string; body: ReactNode; confirm: string; run: () => void };

function Confirm({ ask, onClose }: { ask: Ask; onClose: () => void }) {
  return (
    <Dialog.Root open onOpenChange={(open) => !open && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/55" />
        <Dialog.Content className="fixed top-[22%] left-1/2 z-50 w-[440px] -translate-x-1/2 rounded-[14px] border border-line bg-surface p-5 shadow-2xl shadow-black/60">
          <Dialog.Title className="text-[16px] font-semibold">{ask.title}</Dialog.Title>
          <Dialog.Description asChild>
            <div className="mt-1.5 text-[13px] text-muted">{ask.body}</div>
          </Dialog.Description>
          <div className="mt-5 flex justify-end gap-2">
            <Button onClick={onClose}>Cancel</Button>
            <Button variant="primary" onClick={() => (ask.run(), onClose())}>
              {ask.confirm}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Detail({ workspace, row, store, jobs, onJob, onStage, onClose }: { workspace: Workspace; row: TargetRow; store: Store; jobs: Jobs; onJob: (id: string) => void; onStage: (config: string, target: string) => void; onClose: () => void }) {
  const [detail, setDetail] = useState<TargetDetail>();
  const [error, setError] = useState<string>();
  const [ask, setAsk] = useState<Ask>();
  const [config, setConfig] = useState(() => configFor(workspace, row));
  const snapshot = workspace.snapshot!;
  // The snapshot changes when the files of the target do, so the detail is read again.
  useEffect(() => {
    let live = true;
    call<TargetDetail>('target.detail', { config: workspace.config, target: row.target }).then(
      // Keep the error of an action. A refresh after a refused action must not remove its message.
      (value) => live && setDetail(value),
      (failure) => live && setError(errorText(failure)),
    );
    return () => void (live = false);
  }, [workspace.config, row.target, row.thumbAt, snapshot.at]);
  // The workspace object is new after each refresh, so the effect depends on the paths only.
  useEffect(() => setConfig(configFor(workspace, row)), [workspace.config, row.target]);

  const { status } = row;
  const need = needOf(row);
  const paused = snapshot.pausedUntil > Date.now();
  const tight = paused || (snapshot.quota ? snapshot.quota.used / Math.max(1, snapshot.quota.cap) >= 0.8 : false);
  const running = jobs.jobs.some((job) => job.state === 'running' && job.args.includes(row.target));
  const hasImage = status.raw !== 'missing';
  const group = row.group;
  const groupRows = snapshot.targets.filter((t) => t.group === group);
  const groupOpen = groupRows.reduce((n, t) => n + t.status.review.pending + t.status.review.rejected, 0);

  const fail = (failure: unknown) => setError(errorText(failure));
  const job = (command: string, args: string[]) => {
    setError(undefined);
    jobs.start(config, command, args).then((started) => onJob(started.id), fail);
  };
  const confirm = (label: string, title: string, body: string, run: () => void) => setAsk({ title, body: <p>{body}</p>, confirm: label, run });
  const queue = (force: boolean) => {
    setError(undefined);
    call('queue.add', { config, entries: [{ command: 'gen', target: row.target, force: force || undefined }] })
      .then((result) => {
        const refused = result.results.find((r: { ok: boolean }) => !r.ok);
        if (refused) setError(refused.line);
      }, fail)
      .finally(() => void store.refresh(config));
  };
  /** A generation uses image quota. When little quota is left, the default is the queue, which waits for the reset. */
  const generate = (force: boolean) => {
    const run = () => (tight ? queue(force) : job('gen', force ? [row.target, '--force'] : [row.target]));
    setAsk({
      title: force ? `Replace the art of ${row.target}?` : `Generate ${row.target}?`,
      body: (
        <>
          {force && <p className="mb-2">A new image replaces the generated image that is there now. Approved art keeps its approved copy, and `restore` brings back the last version.</p>}
          <p>{tight ? 'The image quota is almost used, so this target is added to the queue. A session that runs the queue generates it after the reset.' : 'This uses the image quota of your Codex account.'}</p>
        </>
      ),
      confirm: tight ? 'Add to queue' : force ? 'Replace' : 'Generate',
      run,
    });
  };

  const primary: Record<Need, ReactNode> = {
    generate: (
      <Button variant="primary" onClick={() => generate(false)}>
        {tight ? 'Add to queue' : 'Generate'}
      </Button>
    ),
    cut: (
      <Button variant="primary" onClick={() => job('cut', [row.target])}>
        Cut
      </Button>
    ),
    final: (
      <Button variant="primary" onClick={() => job('final', [row.target])}>
        Finalise
      </Button>
    ),
    review: <span className="text-[12.5px] text-muted">Waits for your review. Review in chat with a proof, or in the Review view when it is ready.</span>,
    rejected: (
      <Button variant="primary" onClick={() => generate(true)}>
        {tight ? 'Queue new art' : 'Generate new art'}
      </Button>
    ),
    pack: group ? (
      <Hint text={groupOpen ? `${groupOpen} assets of this group are pending or rejected. Pack needs every asset approved.` : `Packs the atlas of the group ${group}.`}>
        <span>
          <Button variant="primary" disabled={groupOpen > 0} onClick={() => job('pack', [group])}>
            Pack {group}
          </Button>
        </span>
      </Hint>
    ) : null,
    done: <span className="text-[12.5px] text-muted">Approved and packed. No action is necessary.</span>,
  };

  const configs = workspace.group.projects.filter((p) => p.ok);
  const meta = detail?.meta as { warnings?: string[]; gate?: { passed: boolean; at: string; results: { name: string; code: number; output: string }[] }; generatedAt?: string; finalScale?: number; references?: { ref?: string; file?: string; role?: string }[] } | null | undefined;
  return (
    <div className="flex h-full flex-col">
      <div className="flex items-start gap-3 border-b border-line px-5 py-3.5">
        <div className="min-w-0 flex-1">
          <div className="selectable truncate font-mono text-[15px] font-medium">{row.target}</div>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-[12px] text-muted">
            <Chip tone={needTone[need]}>{needLabel[need]}</Chip>
            <span>{row.group ?? 'no group'}</span>
            <span>·</span>
            <span>
              {row.compose}, {row.kind}
              {row.view ? `, ${row.view}` : ''}
            </span>
          </div>
        </div>
        {detail && (
          <IconButton label="Show the folder in the Finder" onClick={() => void call('app.reveal', { file: detail.raw ?? detail.assets.find((a) => a.final ?? a.cut)?.final ?? `${detail.dir}/meta.json` })}>
            <FolderOpen size={15} />
          </IconButton>
        )}
        <IconButton label="Close" onClick={onClose}>
          <X size={16} />
        </IconButton>
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-5 py-4">
        {error && (
          <div className="mb-3">
            <Banner tone="rejected">{error}</Banner>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {running ? <Chip tone="accent" pulse>a job runs</Chip> : primary[need]}
          <span className="flex-1" />
          {status.final === 'done' && (
            <Button size="sm" onClick={() => onStage(workspace.config, row.target)}>
              Open in Stage
            </Button>
          )}
          {hasImage && need !== 'cut' && (
            <Button size="sm" variant="ghost" disabled={running} onClick={() => confirm('Cut again', `Cut ${row.target} again?`, 'The cut files of this target are made again from the generated image. Run final after it.', () => job('cut', [row.target, '--force']))}>
              Cut again
            </Button>
          )}
          {status.cut === 'done' && need !== 'final' && (
            <Button size="sm" variant="ghost" disabled={running} onClick={() => confirm('Finalise again', `Finalise ${row.target} again?`, 'The final files of this target are made again from the cut files.', () => job('final', [row.target, '--force']))}>
              Finalise again
            </Button>
          )}
          {hasImage && need !== 'rejected' && (
            <Button size="sm" variant="ghost" disabled={running} onClick={() => generate(true)}>
              New art
            </Button>
          )}
          <Hint text="Puts back the files from before the last redo of this target.">
            <span>
              <Button size="sm" variant="ghost" disabled={running} onClick={() => confirm('Restore', `Restore ${row.target}?`, 'The files from before the last redo replace the files that are there now.', () => job('restore', [row.target]))}>
                Restore
              </Button>
            </span>
          </Hint>
        </div>
        {configs.length > 1 && (
          <label className="mt-3 flex items-center gap-2 text-[12px] text-muted">
            Style
            <select className="no-drag h-7 rounded-[7px] border border-line bg-bg px-2 text-[12px] text-text" value={config} onChange={(e) => setConfig(e.target.value)}>
              {configs.map((p) => (
                <option key={p.config} value={p.config}>
                  {p.name} ({p.config.replace(`${snapshot.root}/`, '')})
                </option>
              ))}
            </select>
            <span>The ukiyo.json that commands for this target use.</span>
          </label>
        )}

        {(status.warnings.length > 0 || status.aspect.length > 0 || status.stale.length > 0) && (
          <div className="mt-4 flex flex-col gap-1.5">
            {status.stale.length > 0 && <Banner tone="pending">The atlas ships an older size of {status.stale.join(', ')}. Pack the group again.</Banner>}
            {[...status.warnings, ...status.aspect.map((a) => `Aspect ratio: ${a}`)].slice(0, 6).map((w, i) => (
              <Banner key={i} tone="pending">
                {w}
              </Banner>
            ))}
          </div>
        )}
        {meta?.gate && !meta.gate.passed && (
          <div className="mt-3">
            <Banner tone="rejected">
              The gate failed, so this target cannot be approved or packed:
              {meta.gate.results.filter((r) => r.code !== 0).map((r) => (
                <div key={r.name} className="mt-1 font-mono text-[11.5px] whitespace-pre-wrap">
                  {r.name}: {r.output.trim().split('\n').slice(-3).join('\n')}
                </div>
              ))}
            </Banner>
          </div>
        )}

        {!detail ? (
          <div className="mt-6 text-[13px] text-muted">{error ? '' : 'Reading the target…'}</div>
        ) : (
          <>
            {detail.motion && (
              <div className="mt-5">
                <h3 className="mb-2 text-[11px] font-semibold tracking-[0.09em] text-muted uppercase">Motion</h3>
                <Picture file={detail.motion} at={row.thumbAt} label="motion.gif" tall />
              </div>
            )}
            <div className="mt-5">
              <h3 className="mb-2 text-[11px] font-semibold tracking-[0.09em] text-muted uppercase">Assets ({detail.assets.length})</h3>
              {detail.assets.some((a) => a.final ?? a.cut) ? (
                <div className="grid grid-cols-[repeat(auto-fill,minmax(120px,1fr))] gap-3">
                  {detail.assets.filter((a) => a.final ?? a.cut).map((asset) => {
                    const state = (asset.meta as { status?: string } | null)?.status;
                    return (
                      <div key={asset.name}>
                        <Picture file={(asset.final ?? asset.cut)!} at={row.thumbAt} label={asset.name} />
                        <div className="mt-0.5 text-center text-[11px]">
                          {!asset.final ? <span className="text-muted">cut only</span> : state === 'approved' ? <span className="text-approved">approved</span> : state === 'rejected' ? <span className="text-rejected">rejected</span> : <span className="text-pending">pending</span>}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="text-[12.5px] text-muted">{hasImage ? 'The image is not cut yet. Cut makes one file for each asset.' : 'No image yet.'}</div>
              )}
            </div>
            {detail.raw && (
              <div className="mt-5">
                <h3 className="mb-2 text-[11px] font-semibold tracking-[0.09em] text-muted uppercase">Generated image</h3>
                <Picture file={detail.raw} at={row.thumbAt} label="raw.png" tall />
              </div>
            )}
            <div className="mt-5">
              <h3 className="mb-1 text-[11px] font-semibold tracking-[0.09em] text-muted uppercase">Details</h3>
              <Field label="Steps">
                generated {status.raw} · cut {status.cut} · final {status.final} · packed {status.packed}
              </Field>
              <Field label="Review">
                {status.review.approved} approved · {status.review.pending} pending · {status.review.rejected} rejected
                {status.plan ? ` · part plan ${status.plan}` : ''}
              </Field>
              {meta?.generatedAt && <Field label="Generated">{new Date(meta.generatedAt).toLocaleString()}</Field>}
              {meta?.finalScale && <Field label="Final scale">{meta.finalScale}x</Field>}
              {detail.size && <Field label="Size check">{(detail.size as { ok: boolean }).ok ? 'One image gives each frame its drawn size.' : 'One image is too small for the drawn size. See `ukiyo size`.'}</Field>}
              {meta?.references?.length ? <Field label="References">{meta.references.map((r) => `${r.ref ?? r.file ?? '?'}${r.role ? ` (${r.role})` : ''}`).join(', ')}</Field> : null}
              <Field label="Folder">
                <Mono className="text-[11.5px] break-all">{detail.dir}</Mono>
              </Field>
            </div>
            <details className="mt-4">
              <summary className="cursor-default text-[12px] text-muted hover:text-text">Manifest entry (read-only)</summary>
              <pre className="selectable mt-2 max-h-80 overflow-auto rounded-[10px] border border-line bg-bg p-3 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap">{JSON.stringify(detail.target, null, 2)}</pre>
            </details>
          </>
        )}
      </div>
      {ask && <Confirm ask={ask} onClose={() => setAsk(undefined)} />}
    </div>
  );
}

// ---- the view ----

export function Targets({ store, jobs, onJob, onStage, onSetup }: { store: Store; jobs: Jobs; onJob: (id: string) => void; onStage: (config: string, target: string) => void; onSetup: () => void }) {
  const [query, setQuery] = useState('');
  const [need, setNeed] = useState<Need | 'all'>(() => (localStorage.getItem('targets.need') as Need | 'all' | null) ?? 'all');
  const [selected, setSelected] = useState<Picked>();
  const search = useRef<HTMLInputElement>(null);
  useEffect(() => localStorage.setItem('targets.need', need), [need]);
  const shown = useActive();
  // Cmd+F goes to the search field.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey && event.key === 'f') (event.preventDefault(), search.current?.focus());
      if (event.key === 'Escape' && document.activeElement === search.current) (setQuery(''), search.current?.blur());
    };
    if (!shown) return undefined;
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [shown]);

  // The targets of each project in the project filter of the header.
  const scope = useScope();
  const spaces = inUse(scope, store.workspaces);
  const stamp = spaces.map((w) => `${w.config}@${w.snapshot?.at ?? ''}`).join('|');
  const all = useMemo(() => spaces.map((workspace): Listed<TargetRow> => ({ workspace, rows: (workspace.snapshot?.targets ?? []).filter((r) => inScope(scope, workspace, r.group)) })), [stamp, scope]);
  const total = all.reduce((n, entry) => n + entry.rows.length, 0);
  const counts = useMemo(() => {
    const out: Record<string, number> = { all: total };
    for (const entry of all) for (const row of entry.rows) out[needOf(row)] = (out[needOf(row)] ?? 0) + 1;
    return out;
  }, [all]);
  const listed = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return all.map((entry) => ({ workspace: entry.workspace, rows: entry.rows.filter((row) => (need === 'all' || needOf(row) === need) && words.every((w) => row.target.toLowerCase().includes(w) || (row.group ?? '').toLowerCase().includes(w) || row.compose.includes(w))) })).filter((entry) => entry.rows.length);
  }, [all, query, need]);
  const shownRows = listed.reduce((n, entry) => n + entry.rows.length, 0);
  const workspace = selected && spaces.find((w) => w.config === selected.config);
  const row = workspace && all.find((entry) => entry.workspace === workspace)?.rows.find((r) => r.target === selected.target);
  const unread = spaces.find((w) => !w.snapshot);

  if (store.workspaces.length === 0) {
    return (
      <Empty title="No project yet" action={<Button variant="primary" onClick={onSetup}>Add a project</Button>}>
        The targets of a project show here with their state and their images.
      </Empty>
    );
  }
  return (
    <div className="flex h-full">
      <div className={cx('flex min-w-0 flex-col', row ? 'w-[46%] border-r border-line' : 'flex-1')}>
        <div className="flex flex-col gap-2.5 border-b border-line px-4 py-3">
          <div className="flex items-center gap-2">
            <div className="relative min-w-0 flex-1">
              <Search size={14} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted" />
              <input ref={search} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search targets  ⌘F" spellCheck={false} className="no-drag h-8 w-full rounded-[8px] border border-line bg-bg pr-2 pl-8 text-[13px] outline-none focus:border-accent-text" />
            </div>
          </div>
          <div className="flex flex-wrap gap-1" role="tablist" aria-label="State">
            {NEEDS.filter((n) => n.id === 'all' || counts[n.id]).map((n) => (
              <Hint key={n.id} text={n.hint}>
                <button type="button" role="tab" aria-selected={need === n.id} onClick={() => setNeed(n.id)} className={cx('no-drag flex h-6 items-center gap-1.5 rounded-full px-2.5 text-[12px] font-medium', need === n.id ? 'bg-accent text-white' : 'bg-raised text-muted hover:text-text')}>
                  {n.label}
                  <span className={cx('tabular-nums', need === n.id ? 'text-white/75' : 'text-muted/70')}>{counts[n.id] ?? 0}</span>
                </button>
              </Hint>
            ))}
          </div>
        </div>
        <div className="min-h-0 flex-1">
          {total === 0 && unread ? (
            <div className="p-6 text-[13px] text-muted">{unread.error ? `This project cannot be read: ${unread.error}` : 'Reading the project…'}</div>
          ) : shownRows === 0 ? (
            <Empty title="No target matches" action={<Button onClick={() => (setQuery(''), setNeed('all'))}>Clear the filters</Button>}>
              {total === 0 ? 'The manifest has no target yet. An agent session or an editor adds targets to art/manifest.json.' : 'Change the search text or the state, or change the project in the title bar.'}
            </Empty>
          ) : (
            <List listed={listed} selected={selected} onSelect={setSelected} filter={`${scope.config ?? ''}|${scope.app ?? ''}|${scope.sort}|${query}|${need}`} />
          )}
        </div>
        <div className="border-t border-line px-4 py-1.5 text-[11.5px] text-muted">
          {shownRows} of {total} targets · ↑ ↓ to move
        </div>
      </div>
      {workspace && row && (
        <div className="min-w-0 flex-1">
          <Detail key={`${workspace.config}|${row.target}`} workspace={workspace} row={row} store={store} jobs={jobs} onJob={onJob} onStage={onStage} onClose={() => setSelected(undefined)} />
        </div>
      )}
    </div>
  );
}
