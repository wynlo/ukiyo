import { createContext, useContext } from 'react';
import type { Workspace } from './store';

/**
 * An app of a workspace. Several apps can share one manifest, and the
 * manifest has no field for the app. The first word of the atlas group gives
 * it: `shrine-props` and `shrine-altar` are in `shrine`.
 */
export type App = { id: string; label: string; count: number };

export const SHARED = 'shared';
/** A first word with fewer targets than this, and no `ukiyo.json` of its own, goes to the shared section. */
const MIN_TARGETS = 20;

const first = (group?: string | null): string => (group ?? '').split('-')[0] ?? '';
const folderOf = (config: string): string => config.split('/').at(-2) ?? '';

export const projectName = (workspace: Workspace): string => workspace.snapshot?.root.split('/').at(-1) ?? folderOf(workspace.config) ?? 'project';

/** `project.groups` of a `ukiyo.json` gives more first words to its app: word to the id of the app. */
function aliases(workspace: Workspace): Map<string, string> {
  const out = new Map<string, string>();
  for (const project of workspace.group.projects) for (const word of project.groups ?? []) out.set(word, folderOf(project.config));
  return out;
}
const wordOf = (workspace: Workspace, group?: string | null): string => aliases(workspace).get(first(group)) ?? first(group);

const known = new WeakMap<object, App[]>();

/** The apps of a workspace, largest first, with the shared section last. A workspace with one app has no apps. */
export function appsOf(workspace: Workspace): App[] {
  const snapshot = workspace.snapshot;
  if (!snapshot) return [];
  const kept = known.get(snapshot);
  if (kept) return kept;
  const counts = new Map<string, number>();
  const alias = aliases(workspace);
  for (const row of snapshot.targets) {
    const word = alias.get(first(row.group)) ?? first(row.group);
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  // A `ukiyo.json` in a folder with the name of the first word gives the app its name.
  const names = workspace.group.projects.map((p) => p.name);
  const labels = new Map<string, string>();
  for (const project of workspace.group.projects) {
    const unique = project.name && names.filter((name) => name === project.name).length === 1;
    labels.set(folderOf(project.config), unique ? project.name! : folderOf(project.config));
  }
  const apps: App[] = [];
  let shared = 0;
  for (const [word, count] of counts) {
    if (word && (labels.has(word) || count >= MIN_TARGETS)) apps.push({ id: word, label: labels.get(word) ?? word, count });
    else shared += count;
  }
  apps.sort((a, b) => b.count - a.count);
  const out = apps.length === 0 ? [] : shared ? [...apps, { id: SHARED, label: 'Shared', count: shared }] : apps;
  known.set(snapshot, out);
  return out;
}

/** The app of an atlas group. */
export function appOf(workspace: Workspace, group?: string | null): string {
  const apps = appsOf(workspace);
  const word = wordOf(workspace, group);
  return apps.some((app) => app.id === word) ? word : SHARED;
}

export const appLabel = (workspace: Workspace, id: string): string => appsOf(workspace).find((app) => app.id === id)?.label ?? 'Shared';

/** `recent`: the target with the newest generated image first. `manifest`: the order of the manifest. */
export type Sort = 'recent' | 'manifest';

/** The project and the app that the views show, and the order of their lists. No project: all of them. */
export type Scope = { config?: string; app?: string; sort?: Sort };
export const ScopeContext = createContext<Scope>({});
export const useScope = (): Scope => useContext(ScopeContext);

/** True when a target of this atlas group, in this project, is in the scope. */
export const inScope = (scope: Scope, workspace: Workspace, group?: string | null): boolean =>
  (!scope.config || scope.config === workspace.config) && (!scope.app || scope.config !== workspace.config || appOf(workspace, group) === scope.app);

/**
 * Rows in sections, one for each app, in the order of `appsOf`. In a
 * section the rows keep their order, or the newest generated image is first.
 */
export function inSections<T>(workspace: Workspace, rows: T[], groupOf: (row: T) => string | null | undefined, sort: Sort | undefined, timeOf: (row: T) => number | undefined): { app: string; label: string; rows: T[] }[] {
  const ordered = sort === 'manifest' ? rows : [...rows].sort((a, b) => (timeOf(b) ?? 0) - (timeOf(a) ?? 0));
  const apps = appsOf(workspace);
  if (apps.length === 0) return ordered.length ? [{ app: '', label: '', rows: ordered }] : [];
  const by = new Map<string, T[]>();
  for (const row of ordered) {
    const app = appOf(workspace, groupOf(row));
    const list = by.get(app);
    if (list) list.push(row);
    else by.set(app, [row]);
  }
  return apps.filter((app) => by.has(app.id)).map((app) => ({ app: app.id, label: app.label, rows: by.get(app.id)! }));
}

/** The workspaces in the scope. */
export const inUse = (scope: Scope, workspaces: Workspace[]): Workspace[] => workspaces.filter((w) => !scope.config || w.config === scope.config);

/** The rows of one workspace in a list of several workspaces. */
export type Listed<T> = { workspace: Workspace; rows: T[] };

/** The title of a section in a list: the app, with the workspace before it when the list has several workspaces. */
export const sectionTitle = (workspace: Workspace, label: string, many: boolean): string => (many ? (label ? `${projectName(workspace)} · ${label}` : projectName(workspace)) : label);
