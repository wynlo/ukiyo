// Draws the menu bar icons into app/resources and the app icon (icon.icns) into app/brand. Run from the repository root: node app/brand/tray.mjs
// `...Template` images are black with alpha: macOS colours them for a light or a dark menu bar.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const sharp = createRequire(path.join(here, '../../package.json'))('sharp');
const out = path.join(here, '..', 'resources');

const wave = 'M2 55 C 20 37, 36 37, 50 50 S 80 63, 98 45';
// The mark fills the 18 pt menu bar slot with a small margin. `dot` adds the busy dot at the top right.
const svg = (color, dot) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
<mask id="m"><rect width="100" height="100" fill="#fff"/><path d="${wave}" fill="none" stroke="#000" stroke-width="11" stroke-linecap="round"/>${dot ? '<circle cx="84" cy="18" r="22" fill="#000"/>' : ''}</mask>
<circle cx="50" cy="50" r="42" fill="${color}" mask="url(#m)"/>${dot ? `<circle cx="84" cy="18" r="13" fill="${color}"/>` : ''}</svg>`;

const icons = { trayTemplate: svg('#000', false), trayBusyTemplate: svg('#000', true), trayAttention: svg('#E0A33A', true) };
for (const [name, source] of Object.entries(icons)) {
  for (const [suffix, size] of [['', 18], ['@2x', 36]]) await sharp(Buffer.from(source), { density: 72 * (size / 100) * 4 }).resize(size, size).png().toFile(path.join(out, `${name}${suffix}.png`));
}
// The app icon, for the Dock in development and for notifications.
await sharp(path.join(here, 'icon.svg'), { density: 72 }).resize(512, 512).png().toFile(path.join(out, 'icon.png'));
// The icon of the packaged app. Each size is drawn from the SVG.
const iconset = path.join(os.tmpdir(), `ukiyo-${process.pid}.iconset`);
fs.mkdirSync(iconset, { recursive: true });
for (const size of [16, 32, 128, 256, 512]) {
  for (const [suffix, px] of [['', size], ['@2x', size * 2]]) await sharp(path.join(here, 'icon.svg'), { density: 72 * (px / 256) }).resize(px, px).png().toFile(path.join(iconset, `icon_${size}x${size}${suffix}.png`));
}
execFileSync('iconutil', ['-c', 'icns', '-o', path.join(here, 'icon.icns'), iconset]);
fs.rmSync(iconset, { recursive: true, force: true });
console.log(`wrote ${Object.keys(icons).length * 2 + 1} files to app/resources`);
