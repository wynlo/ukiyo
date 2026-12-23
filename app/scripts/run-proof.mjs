// Runs the packaged app once and prints what the bundled bridge answered.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const folder = 'mac-arm64';
if (!fs.existsSync(path.join(app, 'release', folder, 'Ukiyo.app'))) throw new Error('No packaged app in app/release. Run `npm run dist` first.');
// A copy outside the repository: inside it, Node finds the node_modules of the repository, and a package with no modules still passes.
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ukiyo-proof-'));
execFileSync('cp', ['-R', path.join(app, 'release', folder, 'Ukiyo.app'), temp]);
const binary = path.join(temp, 'Ukiyo.app', 'Contents', 'MacOS', 'Ukiyo');
const out = path.join(temp, 'proof.json');
// Use a PATH without Node, because the app must not need it.
try {
  execFileSync(binary, [], { env: { HOME: os.homedir(), PATH: '/usr/bin:/bin', UKIYO_PROOF_OUT: out }, stdio: 'inherit', timeout: 60000 });
} catch (error) {
  console.error(`the app exited with ${error.status}`);
  process.exitCode = 1;
}
const result = JSON.parse(fs.readFileSync(out, 'utf8'));
const [hello, health] = result.replies ?? [];
if (result.error) console.log(result.error);
console.log(`${folder}: packaged ${result.packaged}, electron ${result.electron}, bridge node ${hello?.node}`);
for (const check of health?.checks ?? []) console.log(`${check.ok ? 'ok  ' : 'FAIL'} ${check.name}: ${check.details[0] ?? ''}`);
if (result.stderr) console.log(result.stderr);
const sharp = health?.checks?.find((c) => c.name === 'sharp');
if (!sharp?.ok) process.exitCode = 1;
