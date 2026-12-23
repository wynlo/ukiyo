// Copies the built CLI and its runtime dependencies to app/build/cli. The app
// ships this folder as a resource and runs it with the Node runtime of Electron,
// so a person who installs the app needs no Node and no ukiyo package.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(app, '..');
const out = path.join(app, 'build', 'cli');
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: 'inherit' });

run('npm', ['run', 'build'], repo);
fs.mkdirSync(out, { recursive: true });
for (const name of ['dist', 'prompts', 'skills']) {
  fs.rmSync(path.join(out, name), { recursive: true, force: true });
  fs.cpSync(path.join(repo, name), path.join(out, name), { recursive: true });
}
const pkg = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8'));
// Runtime fields only: no scripts, so `npm install` here builds nothing.
fs.writeFileSync(path.join(out, 'package.json'), `${JSON.stringify({ name: pkg.name, version: pkg.version, type: pkg.type, license: pkg.license, dependencies: pkg.dependencies }, null, 2)}\n`);
fs.copyFileSync(path.join(repo, 'package-lock.json'), path.join(out, 'package-lock.json'));
run('npm', ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], out);
console.log(`staged the CLI in ${path.relative(repo, out)}`);
