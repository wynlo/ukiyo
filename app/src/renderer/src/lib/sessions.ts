import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { call } from './api';
import type { Store } from './store';

const SESSION = /^local_[0-9a-f-]{36}$/;

/** The id of a Claude session that the app can open, else undefined. */
export const sessionId = (value: string | undefined): string | undefined => (value && SESSION.test(value) ? value : undefined);

/** The titles of the Claude sessions that added queue entries, by session id. A session that the Claude app does not list has no title. */
export function useSessionTitles(store: Store): Record<string, string> {
  const ids = useMemo(() => [...new Set(store.workspaces.flatMap((w) => [...(w.snapshot?.queue.entries ?? []), ...(w.snapshot?.queue.direct ?? [])].flatMap((e) => sessionId(e.session) ?? [])))].sort(), [store.workspaces]);
  const key = ids.join(',');
  const [titles, setTitles] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!key) return;
    let live = true;
    call<Record<string, string>>('app.sessions', { ids: key.split(',') })
      .then((found) => live && setTitles(found))
      .catch(() => undefined);
    return () => void (live = false);
  }, [key]);
  return titles;
}

export const SessionTitles = createContext<Record<string, string>>({});
export const useSessionTitle = (session: string | undefined): string | undefined => useContext(SessionTitles)[session ?? ''];

/** The session of the newest queue entry of a target, in the project of `config`. */
export function sessionOf(store: Store, config: string, target: string): string | undefined {
  const entries = store.workspaces.filter((w) => w.config === config || w.group.projects.some((p) => p.config === config)).flatMap((w) => w.snapshot?.queue.entries ?? []);
  return entries
    .filter((e) => e.target === target && sessionId(e.session))
    .sort((a, b) => b.addedAt.localeCompare(a.addedAt))[0]?.session;
}
