import fs from 'node:fs';
import path from 'node:path';
import { cacheBase, projectKey } from './backup.js';
import type { ResolvedConfig } from './config.js';
import { assetNames, type Manifest, type Target } from './manifest.js';

/**
 * `ukiyo prune`: finds output files that the manifest no longer uses and
 * moves them out of the project. Nothing is deleted. The archive keeps the
 * paths relative to the output folder, so a copy back restores them.
 *
 * - `orphan`: a target folder with no manifest entry.
 * - `stale`: a file in `cut/`, `final/` or `registered/` whose name is not an
 *   output of its target (an asset that was renamed or removed).
 * - `intermediate` (only with `intermediates`): files that `ukiyo sheet` and
 *   `ukiyo final` write again: `sheet.png`, `plan-grid.png`, `motion.gif`,
 *   `registered/`, and `sheet.html` and `preview.html` from older versions.
 *
 * `raw.png`, `ref.png`, `frames/`, `meta.json` and `plan-labels.json` of a
 * manifest target are never moved: they cost a generation call to make again.
 */
export type PruneReason = 'orphan' | 'stale' | 'intermediate';

export type PruneEntry = {
  /** Path relative to the output folder. */
  path: string;
  reason: PruneReason;
  bytes: number;
};

export type PruneOptions = { intermediates?: boolean };

const STAGE_DIRS = ['cut', 'final', 'registered'] as const;
const INTERMEDIATE_FILES = ['sheet.png', 'sheet.html', 'plan-grid.png', 'motion.gif', 'preview.html'];
const IGNORED = new Set(['.DS_Store']);

/** The names a target may have in `cut/`, `final/` and `registered/`. */
function knownNames(target: Target): Set<string> {
  const names = new Set(assetNames(target));
  // A split's `add` entries without `rest` are cut but never finalised: pieces come from them.
  if (target.compose === 'split') for (const entry of target.add) names.add(entry.id);
  // The cut edit of a side view tileset.
  if (target.compose === 'tileset') names.add('edge');
  // The joint check of a puppet, in `registered/`.
  if (target.compose === 'puppet') names.add('joints');
  return names;
}

function sizeOf(file: string): number {
  const stat = fs.statSync(file);
  if (!stat.isDirectory()) return stat.size;
  return fs.readdirSync(file).reduce((sum, name) => sum + sizeOf(path.join(file, name)), 0);
}

function list(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((name) => !IGNORED.has(name)).sort();
}

export function findPrunable(config: ResolvedConfig, manifest: Manifest, options: PruneOptions = {}): PruneEntry[] {
  const entries: PruneEntry[] = [];
  const add = (abs: string, reason: PruneReason) => entries.push({ path: path.relative(config.outDir, abs), reason, bytes: sizeOf(abs) });
  const byName = new Map(manifest.map((t) => [t.target, t]));

  for (const name of list(config.outDir)) {
    const dir = path.join(config.outDir, name);
    if (!fs.statSync(dir).isDirectory()) continue;
    const target = byName.get(name);
    if (!target) {
      add(dir, 'orphan');
      continue;
    }
    const known = knownNames(target);
    for (const stage of STAGE_DIRS) {
      const stageDir = path.join(dir, stage);
      if (stage === 'registered' && options.intermediates) {
        if (list(stageDir).length) add(stageDir, 'intermediate');
        continue;
      }
      for (const file of list(stageDir)) {
        if (path.extname(file) !== '.png' || !known.has(path.basename(file, '.png'))) add(path.join(stageDir, file), 'stale');
      }
    }
    if (options.intermediates) {
      for (const file of INTERMEDIATE_FILES) {
        if (fs.existsSync(path.join(dir, file))) add(path.join(dir, file), 'intermediate');
      }
    }
  }
  return entries;
}

/** `<cache>/archive/<project>/<UTC timestamp>`. */
export function defaultArchiveDir(config: ResolvedConfig, now = new Date()): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  return path.join(cacheBase(), 'archive', projectKey(config), stamp);
}

function move(from: string, to: string): void {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
    fs.cpSync(from, to, { recursive: true });
    fs.rmSync(from, { recursive: true, force: true });
  }
}

/**
 * Moves the entries to `archiveDir` and writes `archive.json` there with the
 * project, the time and the list. Empty stage folders left behind are removed.
 */
export function archiveEntries(config: ResolvedConfig, entries: PruneEntry[], archiveDir: string): void {
  if (!entries.length) return;
  if (fs.existsSync(archiveDir) && fs.readdirSync(archiveDir).length) throw new Error(`archive folder is not empty: ${archiveDir}`);
  for (const entry of entries) {
    move(path.join(config.outDir, entry.path), path.join(archiveDir, entry.path));
  }
  for (const entry of entries) {
    const parent = path.dirname(path.join(config.outDir, entry.path));
    if (parent !== config.outDir && fs.existsSync(parent) && fs.readdirSync(parent).every((n) => IGNORED.has(n))) {
      fs.rmSync(parent, { recursive: true, force: true });
    }
  }
  const record = { project: config.project.name, outDir: config.outDir, archivedAt: new Date().toISOString(), entries };
  fs.writeFileSync(path.join(archiveDir, 'archive.json'), `${JSON.stringify(record, null, 2)}\n`);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}
