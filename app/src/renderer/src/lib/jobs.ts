import type { JobInfo } from '@core/bridge/protocol';
import { useCallback, useEffect, useState } from 'react';
import { call, onEvent } from './api';

export type Job = JobInfo & { lines: string[] };

/** One readable line for an event of a job. */
function eventLine(event: any): string {
  if (event.type === 'log') return event.message;
  const what = `${event.step} ${event.target}`;
  if (event.type === 'start') return `start  ${what}${event.message ? `: ${event.message}` : ''}`;
  if (event.type === 'wait') return `wait   ${what}: ${event.message}`;
  return `${String(event.type).padEnd(6)} ${what}${event.message ? `: ${event.message}` : ''}`;
}

/** The jobs the app started in this run, newest first, with their output lines. */
export function useJobs() {
  const [jobs, setJobs] = useState<Job[]>([]);
  useEffect(() => {
    const known = new Set<string>();
    const read = () =>
      void call<Job[]>('job.list').then(
        (list) => {
          for (const job of list) known.add(job.id);
          setJobs([...list].reverse());
        },
        () => undefined,
      );
    read();
    const add = (id: string, line: string) => setJobs((list) => list.map((job) => (job.id === id ? { ...job, lines: [...job.lines.slice(-400), line] } : job)));
    return onEvent(({ event, data }) => {
      // Another view or the menu bar panel started this job. Read the job list of the bridge again.
      const id = event === 'job.exit' || event === 'job.event' || event === 'job.output' ? data.id : undefined;
      if (id && !known.has(id)) {
        known.add(id);
        read();
      }
      if (event === 'job.event') add(data.id, data.event?.type ? eventLine(data.event) : JSON.stringify(data.event));
      if (event === 'job.output') add(data.id, data.line);
      if (event === 'job.exit') setJobs((list) => list.map((job) => (job.id === data.id ? { ...job, ...data, lines: job.lines } : job)));
      // The job list of a restarted bridge is empty, so jobs that were running are set to stopped.
      if (event === 'bridge.stopped') setJobs((list) => list.map((job) => (job.state === 'running' ? { ...job, state: 'stopped' } : job)));
    });
  }, []);
  const start = useCallback(async (config: string, command: string, args: string[] = []): Promise<Job> => {
    const info = await call<JobInfo>('job.start', { config, command, args });
    const job: Job = { ...info, lines: [] };
    // Output lines can arrive before this response.
    setJobs((list) => [{ ...job, lines: list.find((j) => j.id === job.id)?.lines ?? [] }, ...list.filter((j) => j.id !== job.id)]);
    return job;
  }, []);
  const stop = useCallback((id: string) => call('job.stop', { id }), []);
  return { jobs, start, stop, running: jobs.filter((job) => job.state === 'running').length };
}

export type Jobs = ReturnType<typeof useJobs>;
