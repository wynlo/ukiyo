import { AlertTriangle, ChevronRight, Hourglass, ListChecks, Power, RotateCcw, Scissors, Settings2 } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import type { ProjectSummary, Summary } from '../../../main/summary';
import { Button, Chip, cx, IconButton, Mark, Mono } from '../components/ui';
import { call, errorText, onEvent } from '../lib/api';
import { clock, plural } from '../lib/format';
import { useNow } from '../lib/store';

const open = (view?: string) => void call('app.open', { view });

function Label({ children }: { children: ReactNode }) {
  return <div className="px-4 pt-3 pb-1 text-[10.5px] font-semibold tracking-[0.09em] text-muted uppercase">{children}</div>;
}

/** Shows only while the image limit is reached. */
function LimitNotice({ until, now }: { until: number; now: number }) {
  if (until <= now) return null;
  return (
    <div className="border-t border-line px-4 py-2.5 text-[12.5px]">
      <div className="font-medium text-pending tabular-nums">Image limit reached, resets at {clock(until)}</div>
      <div className="mt-0.5 text-[12px] text-muted">Queued work starts automatically after the reset.</div>
    </div>
  );
}

function Project({ project, act }: { project: ProjectSummary; act: (run: () => Promise<unknown>) => void }) {
  const idle = project.state === 'none' && !project.direct.length && !project.queued && !project.blocked && !project.problems.length;
  return (
    <div className="border-t border-line px-4 py-2.5">
      <div className="flex items-center gap-2">
        <span className="truncate text-[13px] font-semibold">{project.name}</span>
        {project.state === 'waiting' && project.resumeAt ? (
          <Chip tone="accent">
            <Hourglass size={10} className="-ml-0.5" /> until {clock(project.resumeAt)}
          </Chip>
        ) : project.state === 'running' || project.direct.length ? (
          <Chip tone="accent" pulse>
            running
          </Chip>
        ) : null}
        <span className="flex-1" />
      </div>
      {project.error && <div className="selectable mt-1 text-[12px] text-rejected">This project cannot be read: {project.error}</div>}
      {project.current && (
        <div className="mt-1 flex items-center gap-1.5 text-[12px]">
          <span className="text-muted">Now</span>
          <Mono className="truncate text-[12px]">{project.current}</Mono>
        </div>
      )}
      {project.direct.map((text, i) => (
        <div key={i} className="mt-1 flex items-center gap-1.5 text-[12px]">
          <span className="text-muted">Now</span>
          <Mono className="truncate text-[12px]">{text}</Mono>
        </div>
      ))}
      {!idle && (
        <div className="mt-0.5 text-[12px] text-muted">
          {[project.queued && `${project.queued} queued`, project.blocked && `${project.blocked} blocked`, project.problems.length && `${project.problems.length} failed`].filter(Boolean).join(' · ') || 'Nothing is queued'}
        </div>
      )}
      {idle && !project.error && <div className="mt-0.5 text-[12px] text-muted">Nothing is queued</div>}
      {project.next.slice(0, 3).map((entry) => (
        <div key={entry.id} className="mt-1 flex items-center gap-2 text-[12px]">
          <span className={cx('h-1.5 w-1.5 shrink-0 rounded-full', entry.blocked ? 'bg-blocked' : 'bg-muted')} />
          <Mono className="min-w-0 flex-1 truncate text-[11.5px]">{entry.label}</Mono>
        </div>
      ))}
      {project.queued + project.blocked > 3 && <div className="mt-1 pl-3.5 text-[11.5px] text-muted">and {project.queued + project.blocked - 3} more</div>}
    </div>
  );
}

/** The items that need a user action. Each item has one button. */
function Attention({ summary, act }: { summary: Summary; act: (run: () => Promise<unknown>) => void }) {
  const items: { key: string; text: ReactNode; action: ReactNode }[] = [];
  for (const project of summary.projects) {
    for (const problem of project.problems) {
      items.push({
        key: problem.id,
        text: (
          <>
            <Mono className="text-[11.5px]">{problem.label}</Mono> {problem.status}: {problem.text || 'no reason given'}
          </>
        ),
        action: (
          <IconButton label="Try again" onClick={() => act(() => call('queue.retry', { config: project.config, keys: [problem.id] }))}>
            <RotateCcw size={13} />
          </IconButton>
        ),
      });
    }
    if (project.needsCut.length) items.push({ key: `${project.config}-cut`, text: `${project.name}: new art is not cut yet (${project.needsCut.length}).`, action: <IconButton label="Cut the new art" onClick={() => act(() => call('job.start', { config: project.config, command: 'cut', args: project.needsCut }))}><Scissors size={13} /></IconButton> });
  }
  if (!items.length) return null;
  return (
    <div className="border-t border-line">
      <Label>Needs attention</Label>
      <div className="pb-1.5">
        {items.slice(0, 5).map((item) => (
          <div key={item.key} className="flex items-start gap-2 px-4 py-1">
            <AlertTriangle size={13} className="mt-0.5 shrink-0 text-pending" />
            <div className="selectable min-w-0 flex-1 text-[12px] leading-snug">{item.text}</div>
            {item.action}
          </div>
        ))}
        {items.length > 5 && <div className="px-4 py-1 text-[11.5px] text-muted">and {items.length - 5} more in the Queue view</div>}
      </div>
    </div>
  );
}

export function Panel() {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [error, setError] = useState<string>();
  const now = useNow(15_000);
  useEffect(() => {
    void call<Summary | null>('app.summary').then(setSummary, (failure) => setError(errorText(failure)));
    const off = onEvent(({ event, data }) => (event === 'summary' ? setSummary(data) : undefined));
    const onKey = (event: KeyboardEvent) => (event.key === 'Escape' ? void call('app.hidePanel') : undefined);
    window.addEventListener('keydown', onKey);
    return () => {
      off();
      window.removeEventListener('keydown', onKey);
    };
  }, []);
  const act = (run: () => Promise<unknown>) => {
    setError(undefined);
    run().catch((failure) => setError(errorText(failure)));
  };
  const pending = summary?.totals.pending ?? 0;

  return (
    <div className="flex h-screen flex-col overflow-hidden rounded-[14px] border border-line bg-surface text-text">
      <div className="flex items-center gap-2 px-4 pt-3.5 pb-1">
        <Mark size={18} className="text-accent" />
        <span className="text-[14px] font-semibold">Ukiyo</span>
        <span className="flex-1" />
        <Button size="sm" onClick={() => open('queue')}>
          Open Ukiyo
        </Button>
      </div>
      {!summary ? (
        <div className="flex flex-1 items-center justify-center text-[12.5px] text-muted">{error ?? 'Reading the projects…'}</div>
      ) : (
        <>
          <LimitNotice until={summary.pausedUntil} now={now} />
          <div className="min-h-0 flex-1 overflow-auto">
            <button type="button" onClick={() => open('review')} className="flex w-full items-center gap-2.5 border-t border-line px-4 py-2.5 text-left hover:bg-raised">
              <ListChecks size={15} className={pending ? 'text-pending' : 'text-muted'} />
              <span className="flex-1 text-[13px]">{pending ? `${plural(pending, 'asset')} wait for your review` : 'No art waits for review'}</span>
              <ChevronRight size={14} className="text-muted" />
            </button>
            <Attention summary={summary} act={act} />
            {summary.projects.length === 0 ? (
              <div className="border-t border-line px-4 py-6 text-center text-[12.5px] text-muted">
                No project yet.
                <div className="mt-2">
                  <Button size="sm" variant="primary" onClick={() => open('setup')}>
                    Add a project
                  </Button>
                </div>
              </div>
            ) : (
              summary.projects.map((project) => <Project key={project.config} project={project} act={act} />)
            )}
          </div>
          {error && <div className="selectable border-t border-rejected/40 bg-rejected/10 px-4 py-2 text-[12px]">{error}</div>}
        </>
      )}
      <div className="flex items-center gap-1 border-t border-line px-2.5 py-1.5">
        <IconButton label="Setup and projects" onClick={() => open('setup')}>
          <Settings2 size={14} />
        </IconButton>
        <span className="flex-1 text-center text-[11px] text-muted">{summary ? `Updated ${clock(summary.at)}` : ''}</span>
        <IconButton label="Quit Ukiyo. A queue that runs continues." onClick={() => void call('app.quit')}>
          <Power size={14} />
        </IconButton>
      </div>
    </div>
  );
}
