import { useCallback, useEffect, useRef, useState } from 'react';
import { call, errorText, onEvent, type ProjectGroup, type ProjectSnapshot } from './api';

/** One manifest with its `ukiyo.json` files, its last snapshot and the error of the last refresh. */
export type Workspace = { group: ProjectGroup; config: string; snapshot?: ProjectSnapshot; error?: string; loading: boolean };

export type Store = {
  ready: boolean;
  workspaces: Workspace[];
  error?: string;
  refresh: (config?: string) => Promise<void>;
  reload: () => Promise<void>;
  addProject: (path: string) => Promise<void>;
  removeProject: (config: string) => Promise<void>;
};

/** The first `ukiyo.json` of a group that loads. The configs of a group share the manifest, the art and the queue. */
const lead = (group: ProjectGroup): string => (group.projects.find((p) => p.ok) ?? group.projects[0]!).config;

export function useStore(): Store {
  const [ready, setReady] = useState(false);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [error, setError] = useState<string>();
  const current = useRef<Workspace[]>([]);
  current.current = workspaces;

  const patch = (config: string, change: Partial<Workspace>) => setWorkspaces((list) => list.map((w) => (w.config === config ? { ...w, ...change } : w)));

  const refresh = useCallback(async (config?: string) => {
    const targets = current.current.filter((w) => !config || w.config === config || w.group.projects.some((p) => p.config === config));
    await Promise.all(
      targets.map(async (w) => {
        if (!w.group.projects.some((p) => p.ok)) return patch(w.config, { loading: false, error: w.group.projects[0]?.error });
        try {
          patch(w.config, { snapshot: await call<ProjectSnapshot>('project.snapshot', { config: w.config }), error: undefined, loading: false });
        } catch (failure) {
          patch(w.config, { error: errorText(failure), loading: false });
        }
      }),
    );
  }, []);

  const reload = useCallback(async () => {
    try {
      const groups = await call<ProjectGroup[]>('projects.list');
      const next = groups.map((group): Workspace => {
        const config = lead(group);
        const known = current.current.find((w) => w.config === config);
        return { group, config, snapshot: known?.snapshot, loading: !known?.snapshot };
      });
      current.current = next;
      setWorkspaces(next);
      setError(undefined);
      setReady(true);
      await refresh();
    } catch (failure) {
      setError(errorText(failure));
      setReady(true);
    }
  }, [refresh]);

  useEffect(() => {
    void reload();
    // A change on disk, from this app or from a CLI in another session.
    const off = onEvent(({ event, data }) => {
      if (event === 'changed' || event === 'job.exit') void refresh(data.config);
      if (event === 'bridge.stopped') void reload();
    });
    // The state of the queue and the quota change with no file event.
    const timer = setInterval(() => void refresh(), 60_000);
    return () => {
      off();
      clearInterval(timer);
    };
  }, [reload, refresh]);

  const addProject = useCallback(
    async (path: string) => {
      const { failed } = await call<{ failed: { config: string; error: string }[] }>('projects.add', { path, nested: true });
      await reload();
      // The project was added. Report each nested project that did not load.
      if (failed.length) throw new Error(`Added. ${failed.length === 1 ? 'One project in a subfolder was' : `${failed.length} projects in subfolders were`} not added: ${failed.map((f) => `${f.config} (${f.error})`).join(', ')}`);
    },
    [reload],
  );
  const removeProject = useCallback(
    async (config: string) => {
      await call('projects.remove', { config });
      await reload();
    },
    [reload],
  );

  return { ready, workspaces, error, refresh, reload, addProject, removeProject };
}

/** The current time. It updates every `everyMs`, for countdowns. */
export function useNow(everyMs = 30_000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}
