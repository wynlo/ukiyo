import type { ProjectGroup } from '@core/projects';
import type { ProjectSnapshot } from '@core/bridge/snapshot';
import type { QueueEntry } from '@core/queue/store';

/** The data for the menu bar item: one record for all projects. */
export type ProjectSummary = {
  config: string;
  name: string;
  error?: string;
  /** `none`: no session runs the queue. */
  state: 'none' | 'running' | 'waiting';
  resumeAt?: number;
  /** The entry that runs now. */
  current?: string;
  /** The commands that run now outside the queue. */
  direct: string[];
  queued: number;
  blocked: number;
  /** Failed, refused and stale entries. */
  problems: { id: string; label: string; status: string; text: string }[];
  /** The next entries, in run order. */
  next: { id: string; label: string; by: string; blocked?: string }[];
  /** Queued entries can run, but no session runs the queue. */
  stalled: boolean;
  pending: number;
  rejected: number;
  needsCut: string[];
};

export type Summary = {
  at: number;
  pausedUntil: number;
  projects: ProjectSummary[];
  totals: { running: number; queued: number; blocked: number; problems: number; pending: number; stalled: number };
};

const label = (e: QueueEntry) => `${e.command} ${e.target}`;
const folder = (file: string) => file.split('/').at(-2) ?? file;

export function summarize(groups: ProjectGroup[], snapshots: Map<string, ProjectSnapshot | Error>, now = Date.now()): Summary {
  const projects = groups.map((group): ProjectSummary => {
    const config = (group.projects.find((p) => p.ok) ?? group.projects[0]!).config;
    const snapshot = snapshots.get(config);
    const empty = { config, name: folder(config), state: 'none' as const, direct: [], queued: 0, blocked: 0, problems: [], next: [], stalled: false, pending: 0, rejected: 0, needsCut: [] };
    if (!snapshot) return empty;
    if (snapshot instanceof Error) return { ...empty, error: snapshot.message };
    const { queue } = snapshot;
    const open = queue.entries.filter((e) => e.status === 'queued');
    const running = queue.entries.find((e) => e.status === 'running');
    const runnable = open.filter((e) => !e.blocked);
    const waiting = queue.run?.state === 'waiting' && (queue.run.resumeAt ?? 0) > now;
    return {
      config,
      name: snapshot.root.split('/').at(-1) ?? snapshot.name,
      state: !queue.run ? 'none' : waiting ? 'waiting' : 'running',
      resumeAt: waiting ? queue.run!.resumeAt : undefined,
      current: running ? label(running) : undefined,
      direct: queue.direct.map((run) => `${run.command} ${run.current ?? (run.targets.join(', ') || 'all targets')}`),
      queued: runnable.length,
      blocked: open.length - runnable.length,
      problems: queue.entries.filter((e) => e.status === 'failed' || e.status === 'refused' || e.status === 'stale').map((e) => ({ id: e.id, label: label(e), status: e.status, text: e.error ?? '' })),
      next: open.slice(0, 4).map((e) => ({ id: e.id, label: label(e), by: e.addedBy, blocked: e.blocked })),
      stalled: !queue.run && runnable.length > 0,
      pending: snapshot.counts.pending,
      rejected: snapshot.counts.rejected,
      needsCut: queue.needsCut,
    };
  });
  const found = [...snapshots.values()].filter((s): s is ProjectSnapshot => !(s instanceof Error));
  const sum = (pick: (p: ProjectSummary) => number) => projects.reduce((n, p) => n + pick(p), 0);
  return {
    at: now,
    pausedUntil: Math.max(0, ...found.map((s) => s.pausedUntil)),
    projects,
    totals: { running: sum((p) => (p.current ? 1 : 0) + p.direct.length), queued: sum((p) => p.queued), blocked: sum((p) => p.blocked), problems: sum((p) => p.problems.length), pending: sum((p) => p.pending), stalled: sum((p) => (p.stalled ? 1 : 0)) },
  };
}

export type Notice = { title: string; body: string; view: 'queue' | 'review' };

/** The changes between two summaries that get a notification. */
export function notices(before: Summary | null, after: Summary): Notice[] {
  if (!before) return [];
  const out: Notice[] = [];
  for (const project of after.projects) {
    const old = before.projects.find((p) => p.config === project.config);
    if (!old || project.error || old.error) continue;
    const fresh = project.problems.filter((p) => !old.problems.some((o) => o.id === p.id));
    if (fresh.length) out.push({ title: `${project.name}: ${fresh.length === 1 ? 'a queue entry' : `${fresh.length} queue entries`} did not finish`, body: fresh.map((p) => `${p.label}: ${p.text || p.status}`).join('\n'), view: 'queue' });
    if (project.pending > old.pending) out.push({ title: `${project.name}: art is ready for review`, body: `${project.pending} asset${project.pending === 1 ? '' : 's'} wait for your review.`, view: 'review' });
    // Require a running entry. A resume time in the past does not show that the quota is back.
    if (old.state === 'waiting' && project.state === 'running' && project.current) out.push({ title: `${project.name}: the queue continues`, body: 'The image quota was reset. The next entry started.', view: 'queue' });
    const wasBusy = old.state !== 'none' && old.queued + (old.current ? 1 : 0) > 0;
    if (wasBusy && project.state === 'none' && project.queued === 0 && !project.current && !fresh.length) out.push({ title: `${project.name}: the queue is done`, body: project.needsCut.length ? `New art waits for cut: ${project.needsCut.join(', ')}` : 'Every queued generation is finished.', view: 'queue' });
  }
  return out;
}
