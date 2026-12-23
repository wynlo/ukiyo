// Packaging proof (phase 1): the packaged app starts the bundled `ukiyo bridge`
// with the Node runtime of Electron and asks it for a health check. The check
// runs one sharp operation, so it proves that the native module loads there.
// With UKIYO_PROOF_OUT set, the result goes to that file and the app quits.
const { app } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const cli = app.isPackaged ? path.join(process.resourcesPath, 'cli', 'dist', 'cli.js') : path.join(__dirname, '..', 'build', 'cli', 'dist', 'cli.js');

app.whenReady().then(() => {
  const child = spawn(process.execPath, [cli, 'bridge'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
  const result = { cli, packaged: app.isPackaged, electron: process.versions.electron, replies: [], stderr: '' };
  const done = (code) => {
    result.exit = code;
    if (process.env.UKIYO_PROOF_OUT) fs.writeFileSync(process.env.UKIYO_PROOF_OUT, JSON.stringify(result, null, 2));
    else console.log(JSON.stringify(result, null, 2));
    app.exit(result.replies.length === 2 && result.replies.every((r) => r.ok) ? 0 : 1);
  };
  child.stderr.on('data', (chunk) => (result.stderr += chunk));
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    result.replies.push(JSON.parse(line));
    if (result.replies.length === 2) child.stdin.end();
  });
  child.on('error', (error) => ((result.stderr += error.message), done(-1)));
  child.on('close', done);
  child.stdin.write(`${JSON.stringify({ id: 1, method: 'hello' })}\n${JSON.stringify({ id: 2, method: 'health.get' })}\n`);
});
