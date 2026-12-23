import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONFIG_FILE, findNestedConfigs, loadConfig } from './config.js';

/*
 * The ukiyo projects of this machine. The CLI adds a project when a command
 * runs in it. `discoverProjects` adds the projects in the folders near them, so
 * the desktop app lists each project without a search of the full disk. The list
 * holds paths only.
 */

export type ProjectEntry = { config: string; addedAt: string };
/** `ignored` holds the projects that the user removed. `discoverProjects` does not add them again. */
type ProjectsFile = { version: 1; projects: ProjectEntry[]; ignored?: string[] };

/** The per-user folder of ukiyo. `UKIYO_HOME` overrides it (the checks use a temp folder). */
export function ukiyoHome(): string {
  return process.env.UKIYO_HOME ?? path.join(os.homedir(), '.ukiyo');
}

const listFile = () => path.join(ukiyoHome(), 'projects.json');

function read(): ProjectsFile {
  try {
    const data = JSON.parse(fs.readFileSync(listFile(), 'utf8')) as ProjectsFile;
    if (data.version === 1 && Array.isArray(data.projects)) return { version: 1, projects: data.projects.filter((p) => typeof p?.config === 'string'), ignored: Array.isArray(data.ignored) ? data.ignored.filter((p) => typeof p === 'string') : [] };
  } catch {
    // no list yet, or a list that cannot be read: start a new one
  }
  return { version: 1, projects: [], ignored: [] };
}

function write(data: ProjectsFile): void {
  const file = listFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/** A project in a temp folder is a check or a trial, so the list leaves it out. */
function temporary(file: string): boolean {
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  // The file can be absent, so resolve its folder.
  const target = path.join(real(path.dirname(file)), path.basename(file));
  return [os.tmpdir(), '/tmp', '/private/tmp'].some((dir) => target.startsWith(`${real(dir)}${path.sep}`));
}

/** Adds a `ukiyo.json` to the list. Returns false when it was there already, or is not kept. */
export function addProject(configPath: string, force = false): boolean {
  const config = path.resolve(configPath);
  if (!force && temporary(config)) return false;
  const data = read();
  if (data.projects.some((p) => p.config === config)) return false;
  // A project that the user removed returns only when the user adds it again.
  if (!force && data.ignored?.includes(config)) return false;
  data.projects.push({ config, addedAt: new Date().toISOString() });
  data.ignored = data.ignored?.filter((p) => p !== config);
  write(data);
  return true;
}

/** True when git ignores the file. Such a project is the output of a build or a check. */
function gitIgnored(file: string): boolean {
  try {
    execFileSync('git', ['check-ignore', '-q', file], { cwd: path.dirname(file), stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Adds the projects in the folders near the listed projects. The search starts
 * at the parent folder of each listed project and goes four levels down. It
 * does not start at the home folder or in a temp folder. Returns the added paths.
 */
export function discoverProjects(): string[] {
  const data = read();
  const known = new Set([...data.projects.map((p) => p.config), ...(data.ignored ?? [])]);
  const parents = [...new Set(data.projects.map((p) => path.dirname(path.dirname(p.config))))];
  const skipped = (dir: string) => dir === os.homedir() || dir === path.parse(dir).root || temporary(path.join(dir, CONFIG_FILE));
  const roots = parents.filter((dir) => !skipped(dir) && !parents.some((other) => other !== dir && dir.startsWith(`${other}${path.sep}`)));
  const added: string[] = [];
  for (const config of roots.flatMap((root) => findNestedConfigs(root))) {
    if (known.has(config) || gitIgnored(config)) continue;
    known.add(config);
    try {
      loadConfig(config);
    } catch {
      continue; // a file that does not load is not a project
    }
    data.projects.push({ config, addedAt: new Date().toISOString() });
    added.push(config);
  }
  if (added.length) write(data);
  return added;
}

/** `addProject` for the CLI: a command never fails because the list cannot be written. */
export function rememberProject(configPath: string): void {
  if (process.env.UKIYO_NO_REMEMBER) return;
  try {
    addProject(configPath);
  } catch {
    // The CLI works without the list.
  }
}

export function forgetProject(configPath: string): boolean {
  const config = path.resolve(configPath);
  const data = read();
  const rest = data.projects.filter((p) => p.config !== config);
  if (rest.length === data.projects.length) return false;
  write({ version: 1, projects: rest, ignored: [...new Set([...(data.ignored ?? []), config])] });
  return true;
}

/** A folder or a file path, as the user gives it, to the path of its `ukiyo.json`. */
export function configPathOf(given: string): string {
  const full = path.resolve(given);
  const file = fs.existsSync(full) && fs.statSync(full).isDirectory() ? path.join(full, CONFIG_FILE) : full;
  if (!fs.existsSync(file)) throw new Error(`No ${CONFIG_FILE} at ${file}`);
  return file;
}

export type ListedProject = {
  config: string;
  /** False when the file is gone or cannot be read. `error` says why. */
  ok: boolean;
  error?: string;
  name?: string;
  /** More first words of atlas groups that belong to this app (`project.groups`). */
  groups?: string[];
  root?: string;
  manifest?: string;
  out?: string;
  atlas?: string;
  provider?: string;
};

/** One group for each manifest: several `ukiyo.json` files can share a manifest, its art and its queue. */
export type ProjectGroup = { manifest: string; projects: ListedProject[] };

/** The paths in the list. No file is loaded, so a request can check its project with one small read. */
export function listedConfigs(): string[] {
  return read().projects.map((p) => p.config);
}

export function listProjects(): ListedProject[] {
  return read().projects.map(({ config }) => {
    try {
      const loaded = loadConfig(config);
      return { config, ok: true, name: loaded.project.name, groups: loaded.project.groups, root: loaded.root, manifest: loaded.manifestPath, out: loaded.outDir, atlas: loaded.atlasDir, provider: loaded.provider.name };
    } catch (error) {
      return { config, ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
}

export function groupProjects(projects: ListedProject[]): ProjectGroup[] {
  const groups = new Map<string, ListedProject[]>();
  for (const project of projects) {
    const key = project.manifest ?? project.config;
    groups.set(key, [...(groups.get(key) ?? []), project]);
  }
  return [...groups].map(([manifest, list]) => ({ manifest, projects: list }));
}
