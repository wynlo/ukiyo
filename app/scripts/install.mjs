// Replaces /Applications/Ukiyo.app with the build in app/release and starts it.
// Run with `npm run reinstall`, which builds first.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const built = path.join(app, 'release', 'mac-arm64', 'Ukiyo.app');
const installed = '/Applications/Ukiyo.app';
if (!fs.existsSync(built)) throw new Error(`${built} does not exist. Run "npm run pack" first.`);

const running = () => spawnSync('pgrep', ['-x', 'Ukiyo']).status === 0;
if (running()) {
  spawnSync('osascript', ['-e', 'tell application "Ukiyo" to quit']);
  for (let i = 0; i < 20 && running(); i += 1) execFileSync('sleep', ['0.5']);
  if (running()) throw new Error('Ukiyo did not quit. Quit it, then run this again.');
}
// ditto keeps the signature and the symlinks of the frameworks.
fs.rmSync(installed, { recursive: true, force: true });
execFileSync('ditto', [built, installed]);
execFileSync('open', [installed]);
// reinstall-if-changed.mjs compares this file with the source files.
const stamp = path.join(app, 'release', '.installed');
const at = new Date(Number(process.env.UKIYO_BUILD_STARTED) || Date.now());
fs.writeFileSync(stamp, '');
fs.utimesSync(stamp, at, at);
console.log(`installed ${installed}`);
