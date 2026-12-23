import { Play, Square } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button, Card, Chip, cx, Empty, Mono, type Tone } from '../components/ui';
import { errorText } from '../lib/api';
import { ago } from '../lib/format';
import { inScope, projectName, useScope } from '../lib/apps';
import type { Job, Jobs as JobStore } from '../lib/jobs';
import type { Store } from '../lib/store';

const tone: Record<Job['state'], Tone> = { running: 'accent', done: 'approved', failed: 'rejected', stopped: 'blocked' };

function lineClass(line: string): string {
  if (/^error/.test(line)) return 'text-rejected';
  if (/^warn/.test(line)) return 'text-pending';
  if (/^done/.test(line)) return 'text-text';
  return 'text-muted';
}

function Output({ job }: { job: Job }) {
  const box = useRef<HTMLDivElement>(null);
  // The newest line stays in view while the job runs.
  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [job.lines.length]);
  return (
    <div ref={box} className="max-h-72 overflow-auto border-t border-line bg-bg px-4 py-2.5">
      {job.lines.length === 0 ? (
        <div className="text-[12.5px] text-muted">{job.state === 'running' ? 'No output yet.' : 'The command wrote no output.'}</div>
      ) : (
        job.lines.map((line, i) => (
          <div key={i} className={cx('selectable font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap', lineClass(line))}>
            {line}
          </div>
        ))
      )}
    </div>
  );
}

/** The commands the app started, with their progress. */
export function Jobs({ jobs, store, focus }: { jobs: JobStore; store: Store; focus?: string }) {
  const [open, setOpen] = useState<string | undefined>(focus);
  const [error, setError] = useState<string>();
  const scope = useScope();
  // A job is in the project filter when one of its targets is. A job with no target, such as pack, is in each app of its project.
  const spaceOf = (job: Job) => store.workspaces.find((w) => w.group.projects.some((p) => p.config === job.config));
  const list = jobs.jobs.filter((job) => {
    if (!scope.config) return true;
    const workspace = spaceOf(job);
    if (workspace?.config !== scope.config) return false;
    const targets = (workspace.snapshot?.targets ?? []).filter((t) => job.args.includes(t.target));
    return !scope.app || targets.length === 0 || targets.some((t) => inScope(scope, workspace, t.group));
  });
  useEffect(() => setOpen(focus ?? list[0]?.id), [focus, list[0]?.id]);
  if (jobs.jobs.length > 0 && list.length === 0) {
    return (
      <Empty icon={<Play size={28} />} title="No job in this project">
        Jobs of other projects ran. Change the project in the title bar to see them.
      </Empty>
    );
  }
  if (jobs.jobs.length === 0) {
    return (
      <Empty icon={<Play size={28} />} title="No job has run yet">
        A job is a command that you start in the app, such as cut, final or pack. Start one from a target in the Targets view. Generations that wait for the image quota are in the Queue view.
      </Empty>
    );
  }
  return (
    <div className="h-full overflow-auto">
      <div className="mx-auto flex max-w-5xl flex-col gap-3 px-8 py-7">
        {error && <div className="selectable rounded-[10px] border border-rejected/40 bg-rejected/10 px-3.5 py-2.5 text-[13px]">{error}</div>}
        {list.map((job) => (
          <Card key={job.id} className="overflow-hidden">
            <div className="flex items-center gap-3 px-4 py-2.5">
              <button type="button" className="no-drag flex min-w-0 flex-1 items-center gap-3 text-left" aria-expanded={open === job.id} onClick={() => setOpen(open === job.id ? undefined : job.id)}>
                <span className="w-[76px] shrink-0">
                  <Chip tone={tone[job.state]} pulse={job.state === 'running'}>
                    {job.state}
                  </Chip>
                </span>
                <Mono className="truncate text-[13px]">
                  <span className="text-muted">ukiyo</span> {job.command} {job.args.join(' ')}
                </Mono>
              </button>
              <span className="shrink-0 text-[12px] text-muted">
                {(spaceOf(job) && projectName(spaceOf(job)!)) ?? job.config.split('/').at(-2)} · {job.state === 'running' ? `started ${ago(job.startedAt)}` : ago(job.finishedAt)}
                {job.state === 'failed' && ` · exit ${job.code}`}
              </span>
              {job.state === 'running' && (
                <Button size="sm" icon={<Square size={12} />} onClick={() => void jobs.stop(job.id).catch((failure) => setError(errorText(failure)))}>
                  Stop
                </Button>
              )}
            </div>
            {open === job.id && <Output job={job} />}
          </Card>
        ))}
      </div>
    </div>
  );
}
