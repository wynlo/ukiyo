// Rebuilds and reinstalls /Applications/Ukiyo.app when the code of the app or of
// the bundled CLI changed after the last install. The Stop hook in
// .claude/settings.json runs this at the end of each agent turn. See CLAUDE.md.
//
// Exit codes: 0 = nothing to do, or installed. 2 = the build failed. The hook
// then sends the end of the log to the agent.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(app, '..');
const release = path.join(app, 'release');
const stamp = path.join(release, '.installed');
const lock = path.join(release, '.reinstall.lock');
const log = path.join(release, 'reinstall.log');

// The inputs of the build. Add a path here when the app starts to bundle it.
const WATCHED = ['src', 'prompts', 'skills', 'package.json', 'app/src', 'app/resources', 'app/scripts', 'app/package.json', 'app/electron.vite.config.ts'];

if (process.platform !== 'darwin' || process.env.UKIYO_NO_REINSTALL) process.exit(0);

/** The newest change time below a path, in ms. */
function newest(target) {
  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    return 0;
  }
  if (!stat.isDirectory()) return stat.mtimeMs;
  let latest = 0;
  for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.DS_Store') continue;
    latest = Math.max(latest, newest(path.join(target, entry.name)));
  }
  return latest;
}

const installedAt = fs.existsSync(stamp) ? fs.statSync(stamp).mtimeMs : 0;
const changed = WATCHED.filter((name) => newest(path.join(repo, name)) > installedAt);
if (!changed.length) process.exit(0);

// One build at a time. Two sessions can end a turn at the same moment.
fs.mkdirSync(release, { recursive: true });
try {
  fs.mkdirSync(lock);
} catch {
  // A lock older than 15 minutes is from a build that was stopped.
  if (Date.now() - fs.statSync(lock).mtimeMs < 15 * 60_000) process.exit(0);
}

const started = Date.now();
let status = 1;
try {
  const out = fs.openSync(log, 'w');
  fs.writeSync(out, `changed: ${changed.join(', ')}\n`);
  // install.mjs sets the stamp to this time, so an edit made during the build starts the next one.
  status = spawnSync('npm', ['run', 'reinstall'], { cwd: app, stdio: ['ignore', out, out], env: { ...process.env, UKIYO_BUILD_STARTED: String(started) } }).status ?? 1;
  fs.closeSync(out);
} finally {
  fs.rmSync(lock, { recursive: true, force: true });
}
if (status !== 0) {
  const tail = fs.readFileSync(log, 'utf8').trim().split('\n').slice(-25).join('\n');
  console.error(`The Ukiyo app was not reinstalled: "npm run reinstall" failed in app/. Fix the error, then end the turn again.\n${tail}`);
  process.exit(2);
}
console.log(`Reinstalled /Applications/Ukiyo.app (changed: ${changed.join(', ')})`);
