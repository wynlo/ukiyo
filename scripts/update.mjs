#!/usr/bin/env node
// Installs or updates ukiyo from this git checkout. It uses Node built-ins only,
// so it runs before `npm install`. See INSTALL.md and UPDATE.md.
//
//   node scripts/update.mjs            pull, build the CLI, reinstall the app
//   node scripts/update.mjs --setup    first install: no pull, link `ukiyo`, link the skill
//   node scripts/update.mjs --check    report if an update is available, change nothing
//   --no-app                           do not build the desktop app
//   --no-pull                          build the checkout as it is
//   --force                            build when there is no new commit
//
// Exit codes: 0 = done, or nothing to do. 1 = a step failed. 3 = local changes block the pull.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = path.join(repo, 'app');
const installed = '/Applications/Ukiyo.app';
const KNOWN = ['--setup', '--check', '--no-app', '--no-pull', '--force'];
const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);

const stop = (message, code = 1) => {
  console.error(`update: ${message}`);
  process.exit(code);
};
const unknown = args.filter((arg) => !KNOWN.includes(arg));
if (unknown.length) stop(`unknown option ${unknown.join(', ')}. Options: ${KNOWN.join(', ')}`);

const step = (text) => console.log(`\n==> ${text}`);
const git = (...argv) => execFileSync('git', argv, { cwd: repo, encoding: 'utf8' }).trim();
/** Runs a command with its output shown. Stops the script when it fails. */
function run(cmd, argv, cwd = repo) {
  const result = spawnSync(cmd, argv, { cwd, stdio: 'inherit' });
  if (result.status !== 0) stop(`"${cmd} ${argv.join(' ')}" failed in ${path.relative(repo, cwd) || '.'}.`);
}

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 12)) stop(`Node ${process.versions.node} is too old. ukiyo needs Node 22.12 or newer.`);
if (!fs.existsSync(path.join(repo, '.git'))) stop(`${repo} is not a git checkout. Clone https://github.com/wynlo/ukiyo.git and run the script there.`);

const before = git('rev-parse', 'HEAD');
const pull = !has('--setup') && !has('--no-pull');
let behind = 0;

if (pull || has('--check')) {
  step('Look for new commits');
  run('git', ['fetch', '--quiet']);
  let upstream = '';
  try {
    upstream = git('rev-parse', '--abbrev-ref', '@{upstream}');
  } catch {
    stop(`the branch ${git('rev-parse', '--abbrev-ref', 'HEAD')} has no upstream branch. Check out the default branch, then run this again.`);
  }
  behind = Number(git('rev-list', '--count', `HEAD..${upstream}`));
  console.log(behind ? `${behind} new commit${behind === 1 ? '' : 's'} on ${upstream}:` : `No new commit on ${upstream}.`);
  if (behind) console.log(git('log', '--oneline', '--no-decorate', '-20', `HEAD..${upstream}`));
  if (has('--check')) process.exit(0);

  if (behind) {
    const changes = git('status', '--porcelain', '--untracked-files=no');
    if (changes) stop(`this checkout has local changes, so the pull did not run. Commit, stash or discard them, then run this again.\n${changes}`, 3);
    step('Pull');
    run('git', ['pull', '--ff-only', '--quiet']);
  }
}

const withApp = !has('--no-app') && process.platform === 'darwin' && process.arch === 'arm64';
const firstBuild = !fs.existsSync(path.join(repo, 'dist', 'cli.js')) || (withApp && !fs.existsSync(installed));
if (pull && !behind && !firstBuild && !has('--force')) {
  console.log('\nukiyo is up to date. Use --force to build it again.');
  process.exit(0);
}

step('Install the packages and build the CLI');
run('npm', ['install', '--no-audit', '--no-fund']);

if (has('--setup')) {
  step('Link the ukiyo command');
  run('npm', ['link', '--no-audit', '--no-fund']);
  step('Link the Claude Code skill');
  const skill = spawnSync(process.execPath, [path.join(repo, 'dist', 'cli.js'), 'skill', 'install'], { cwd: repo, stdio: 'inherit' });
  if (skill.status !== 0) console.log('The skill was not linked. Run "ukiyo skill install" after you fix the error above.');
}

if (withApp) {
  step('Build the desktop app and replace /Applications/Ukiyo.app (about 1 minute; the first build downloads Electron)');
  run('npm', ['install', '--no-audit', '--no-fund'], app);
  run('npm', ['run', 'reinstall'], app);
} else if (!has('--no-app')) {
  console.log('\nThe desktop app needs a Mac with Apple silicon. This computer gets the CLI only.');
}

const after = git('rev-parse', 'HEAD');
const { version } = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
step('Done');
console.log(`ukiyo ${version} at ${after.slice(0, 7)}${before === after ? '' : ` (was ${before.slice(0, 7)})`}`);
console.log(`CLI: ${path.join(repo, 'dist', 'cli.js')}`);
if (withApp) console.log(`App: ${installed}, started again`);
