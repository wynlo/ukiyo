// Draws the brand proof board: app/brand/proof.png. Run from the repository root: node app/brand/proof.mjs
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const sharp = createRequire(path.join(here, '../../package.json'))('sharp');

const c = { bg: '#0F1012', surface: '#17181C', raised: '#1F2126', line: '#2A2D34', text: '#ECEDEF', muted: '#9A9FAA', accent: '#4F6BED', accentHi: '#7C91F5', amber: '#E0A33A', green: '#3FB27F', red: '#E5604D', grey: '#6B7079', paper: '#F5F5F6', ink: '#17181C' };
const wave = 'M2 55 C 20 37, 36 37, 50 50 S 80 63, 98 45';
let n = 0;
const mark = (x, y, size, color, bg) => {
  const id = `m${(n += 1)}`;
  return `<g transform="translate(${x} ${y}) scale(${size / 100})"><mask id="${id}"><rect width="100" height="100" fill="#fff"/><path d="${wave}" fill="none" stroke="#000" stroke-width="10" stroke-linecap="round"/></mask><circle cx="50" cy="50" r="42" fill="${color}" mask="url(#${id})"/></g>`;
};
const icon = (x, y, size) => `<g transform="translate(${x} ${y}) scale(${size / 1024})">${fs.readFileSync(path.join(here, 'icon.svg'), 'utf8').replace(/<\/?svg[^>]*>/g, '').replace(/id="bg"/g, `id="bg${size}"`).replace(/url\(#bg\)/g, `url(#bg${size})`).replace(/id="cut"/g, `id="cut${size}"`).replace(/url\(#cut\)/g, `url(#cut${size})`)}</g>`;
const font = `font-family="Inter, 'SF Pro Text', 'Helvetica Neue', Helvetica, Arial, sans-serif"`;
const mono = `font-family="'JetBrains Mono', 'SF Mono', Menlo, monospace"`;
const t = (x, y, text, size = 14, fill = c.text, weight = 400, extra = '') => `<text x="${x}" y="${y}" ${font} font-size="${size}" font-weight="${weight}" fill="${fill}" ${extra}>${text}</text>`;
const m = (x, y, text, size = 13, fill = c.text) => `<text x="${x}" y="${y}" ${mono} font-size="${size}" fill="${fill}">${text}</text>`;
const label = (x, y, text) => t(x, y, text.toUpperCase(), 11, c.muted, 600, 'letter-spacing="1.2"');
const chip = (x, y, text, color) => `<rect x="${x}" y="${y - 13}" width="${text.length * 7 + 22}" height="20" rx="10" fill="${color}" fill-opacity="0.16"/><circle cx="${x + 10}" cy="${y - 3}" r="3" fill="${color}"/>${t(x + 18, y + 1, text, 11.5, color, 600)}`;
const swatch = (x, y, color, name) => `<rect x="${x}" y="${y}" width="92" height="56" rx="8" fill="${color}" stroke="${c.line}"/>${t(x, y + 76, name, 12, c.text, 500)}${m(x, y + 93, color, 11, c.muted)}`;

const W = 1600, H = 1080;
const row = (y, status, color, cmd, target, by, note) => `<rect x="656" y="${y}" width="880" height="44" rx="8" fill="${c.surface}" stroke="${c.line}"/>${chip(672, y + 27, status, color)}${m(770, y + 27, cmd, 13, c.muted)}${m(830, y + 27, target, 13, c.text)}${t(1170, y + 27, by, 12, c.muted)}${t(1520, y + 27, note, 12, c.muted, 400, 'text-anchor="end"')}`;
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<rect width="${W}" height="${H}" fill="${c.bg}"/>
${t(64, 70, 'Ukiyo brand proof', 22, c.text, 600)}${t(64, 96, 'Neutral studio tool · dark UI · indigo accent · proof 1', 13, c.muted)}

${label(64, 150, 'Mark')}
<rect x="64" y="166" width="250" height="250" rx="14" fill="${c.surface}" stroke="${c.line}"/>${mark(109, 211, 160, c.accent)}
<rect x="330" y="166" width="250" height="250" rx="14" fill="${c.paper}"/>${mark(375, 211, 160, c.ink)}
${label(64, 452, 'Sizes: 64, 32, 20, 16 px')}
${mark(64, 468, 64, c.text)}${mark(148, 484, 32, c.text)}${mark(200, 490, 20, c.text)}${mark(240, 492, 16, c.text)}
${mark(330, 468, 64, c.accent)}${mark(414, 484, 32, c.accent)}${mark(466, 490, 20, c.accent)}${mark(506, 492, 16, c.accent)}

${label(64, 580, 'App icon')}
${icon(52, 590, 190)}${icon(240, 630, 110)}${icon(350, 660, 64)}${icon(416, 676, 36)}

${label(64, 820, 'Wordmark')}
${mark(64, 838, 56, c.accent)}${t(134, 880, 'Ukiyo', 44, c.text, 600, 'letter-spacing="-1"')}${t(136, 906, 'Game art studio', 14, c.muted)}
<rect x="330" y="838" width="250" height="84" rx="12" fill="${c.paper}"/>${mark(350, 856, 48, c.ink)}${t(410, 892, 'Ukiyo', 36, c.ink, 600, 'letter-spacing="-1"')}

${label(64, 970, 'Menu bar item')}
<rect x="64" y="986" width="516" height="34" rx="8" fill="#2B2C30"/>${t(84, 1008, 'Fri 22 Dec  5:12 PM', 13, '#E9E9EB', 500)}
${mark(300, 994, 18, '#E9E9EB')}${t(322, 1008, '3', 13, '#E9E9EB', 600)}
${mark(380, 994, 18, '#E9E9EB')}<circle cx="399" cy="997" r="3.5" fill="${c.accentHi}"/>${t(410, 1008, 'running', 11, c.muted)}
${mark(480, 994, 18, c.amber)}${t(502, 1008, 'needs you', 11, c.muted)}

${label(656, 150, 'Colours')}
${swatch(656, 166, c.bg, 'Background')}${swatch(764, 166, c.surface, 'Surface')}${swatch(872, 166, c.raised, 'Raised')}${swatch(980, 166, c.line, 'Line')}${swatch(1088, 166, c.text, 'Text')}${swatch(1196, 166, c.muted, 'Muted')}${swatch(1304, 166, c.accent, 'Accent')}${swatch(1412, 166, c.accentHi, 'Accent text')}
${swatch(656, 290, c.amber, 'Pending')}${swatch(764, 290, c.green, 'Approved')}${swatch(872, 290, c.red, 'Rejected')}${swatch(980, 290, c.grey, 'Blocked')}
${chip(1100, 318, 'pending', c.amber)}${chip(1200, 318, 'approved', c.green)}${chip(1306, 318, 'rejected', c.red)}${chip(1410, 318, 'blocked', c.grey)}
${chip(1100, 350, 'running', c.accentHi)}${chip(1200, 350, 'queued', c.muted)}

${label(656, 440, 'Type')}
${t(656, 476, 'Inter: 11 queued, quota resets at 23:52', 22, c.text, 600)}
${t(656, 504, 'Body text 14 px. Short plain sentences, the same terms as the CLI.', 14, c.muted)}
${m(656, 532, 'JetBrains Mono: bubblesdragons-arena-mid-dunes  ukiyo queue add gen', 13, c.text)}

${label(656, 590, 'In use: the queue view')}
<rect x="640" y="606" width="912" height="430" rx="14" fill="${c.bg}" stroke="${c.line}"/>
<rect x="640" y="606" width="912" height="52" rx="14" fill="${c.surface}"/><rect x="640" y="640" width="912" height="18" fill="${c.surface}"/><line x1="640" y1="658" x2="1552" y2="658" stroke="${c.line}"/>
<circle cx="664" cy="632" r="6" fill="#FF5F57"/><circle cx="684" cy="632" r="6" fill="#FEBC2E"/><circle cx="704" cy="632" r="6" fill="#28C840"/>
${mark(730, 622, 20, c.accent)}${t(758, 637, 'Queue', 14, c.text, 600)}${t(820, 637, 'Review', 14, c.muted)}<rect x="872" y="624" width="20" height="18" rx="9" fill="${c.amber}" fill-opacity="0.18"/>${t(882, 637, '3', 11, c.amber, 700, 'text-anchor="middle"')}${t(908, 637, 'Targets', 14, c.muted)}${t(976, 637, 'Stage', 14, c.muted)}
${t(1536, 637, 'Image limit reached, resets at 23:52', 12, c.amber, 500, 'text-anchor="end"')}
${t(656, 690, 'nirvana-engine', 15, c.text, 600)}${chip(778, 690, 'waiting until 23:52', c.accentHi)}${t(1536, 690, 'runner 29689', 12, c.muted, 400, 'text-anchor="end"')}
${row(706, 'queued', c.muted, 'gen', 'bubblesdragons-arena-mid-dunes', 'DNB worlds, monsters, spells ideas', '1 image')}
${row(756, 'queued', c.muted, 'gen', 'bubblesdragons-monster-v9f-bone-king', 'DNB event-based game mode', '1 image')}
${row(806, 'blocked', c.grey, 'gen', 'bubblesdragons-monster-v9f-bone-king-hit', 'DNB event-based game mode', 'Needs cut · Cut')}
${row(856, 'queued', c.muted, 'gen', 'nekomerge-avatars', 'Neko merge with profile and inventory views', '1 image')}
<rect x="656" y="920" width="150" height="36" rx="8" fill="${c.accent}"/>${t(731, 943, 'Add to queue', 13, '#FFFFFF', 600, 'text-anchor="middle"')}
<rect x="818" y="920" width="118" height="36" rx="8" fill="${c.raised}" stroke="${c.line}"/>${t(877, 943, 'Stop runner', 13, c.text, 500, 'text-anchor="middle"')}
${t(656, 1000, 'Blocked: cut/idle.png is missing. Cut the base strip, then the entry runs.', 13, c.muted)}
</svg>`;
fs.writeFileSync(path.join(here, 'proof.svg'), svg);
await sharp(Buffer.from(svg), { density: 144 }).png().toFile(path.join(here, 'proof.png'));
console.log('wrote app/brand/proof.png');
