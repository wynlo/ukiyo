import sharp, { type OverlayOptions } from 'sharp';
import { parseHex, luminance, readRaster, toSharp } from '../ops/raster.js';

/** Draws the review boards: cards in a grid, each with its number, art and facts. */

const WIDTH = 1600;
const MARGIN = 24;
const GAP = 16;
const HEADER = 64;
const PAD = 12;
const TITLE = 40;
const LINE = 19;
const SMALL = 96;
const FONT = 'Helvetica, Arial, sans-serif';
export const COLORS = { page: '#f4f4f5', card: '#ffffff', line: '#d4d4d8', ink: '#18181b', muted: '#63636b', bad: '#c02626', ok: '#15803d', pending: '#a16207' } as const;

export type Picture = { image: string | Buffer; caption?: string };
export type Line = { text: string; color?: string };
export type Card = {
  /** The number to approve or reject. A card with no number is for information. */
  n?: number;
  title: string;
  status?: 'pending' | 'approved' | 'rejected';
  background: string;
  /** Drawn side by side, each as large as fits. Never enlarged more than `maxZoom`. */
  pictures: Picture[];
  maxZoom?: number;
  /** The art at the size of the game on screen, drawn to the right of the pictures. */
  actual?: Buffer;
  /** Drawn in their own size below the pictures. */
  small?: Picture[];
  /** Short facts in two columns, above the lines. */
  legend?: Line[];
  lines: Line[];
};
export type Board = { title: string; subtitle: string; columns: number; artHeight: number; cards: Card[] };

export const escapeXml = (text: string): string => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);

/** About how wide a text is. Helvetica averages a little over half an em. */
const widthOf = (text: string, size: number): number => [...text].reduce((sum, c) => sum + (/[iljtf.,:;|!' ]/.test(c) ? 0.31 : /[mwMW@%]/.test(c) ? 0.87 : /[A-Z0-9_]/.test(c) ? 0.65 : c.charCodeAt(0) > 0x2000 ? 1 : 0.55), 0) * size;

export function fitText(text: string, width: number, size: number): string {
  if (widthOf(text, size) <= width) return text;
  let out = text;
  while (out.length > 1 && widthOf(`${out}…`, size) > width) out = out.slice(0, -1);
  return `${out.trimEnd()}…`;
}

export function wrapText(text: string, width: number, size: number, max: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (line && widthOf(next, size) > width) {
      lines.push(line);
      line = word;
    } else line = next;
  }
  if (line) lines.push(line);
  const kept = lines.slice(0, max);
  if (lines.length > max) kept[max - 1] = `${kept[max - 1]} …`;
  return kept.map((l) => fitText(l, width, size));
}

const text = (x: number, y: number, value: string, size: number, color: string, extra = ''): string => `<text x="${x}" y="${y}" font-family="${FONT}" font-size="${size}" fill="${color}" ${extra}>${escapeXml(value)}</text>`;
const inkOn = (background: string): string => {
  const { r, g, b } = parseHex(background);
  return luminance(r, g, b) > 128 ? '#18181b' : '#ffffff';
};

async function fit(image: string | Buffer, width: number, height: number, zoom: number): Promise<{ input: Buffer; width: number; height: number }> {
  const meta = await sharp(image).metadata();
  const scale = Math.min(zoom, width / meta.width!, height / meta.height!);
  const [w, h] = [Math.max(1, Math.round(meta.width! * scale)), Math.max(1, Math.round(meta.height! * scale))];
  return { input: await sharp(image).resize(w, h, { fit: 'fill' }).png().toBuffer(), width: w, height: h };
}

export async function drawBoard(board: Board, file: string): Promise<void> {
  const columns = Math.max(1, Math.min(board.columns, board.cards.length));
  // Cards keep the width of a full row, so boards of a proof look the same.
  const cardWidth = Math.floor((WIDTH - MARGIN * 2 - GAP * (board.columns - 1)) / board.columns);
  const inner = cardWidth - PAD * 2;
  const laid = board.cards.map((card) => ({ card, legendRows: Math.ceil((card.legend?.length ?? 0) / 2), lines: card.lines.flatMap((line) => wrapText(line.text, inner, 14, 3).map((t) => ({ ...line, text: t }))) }));
  const width = Math.max(MARGIN * 2 + cardWidth * columns + GAP * (columns - 1), 760);
  const shapes: string[] = [text(MARGIN, 42, fitText(board.title, width * 0.55, 26), 26, COLORS.ink, 'font-weight="bold"'), text(width - MARGIN, 42, fitText(board.subtitle, width * 0.4, 16), 16, COLORS.muted, 'text-anchor="end"')];
  const under: string[] = [];
  const art: OverlayOptions[] = [];
  let y = HEADER;
  for (let row = 0; row < laid.length; row += board.columns) {
    const cells = laid.slice(row, row + board.columns);
    const smallRow = cells.some(({ card }) => card.small?.length) ? SMALL + 28 : 0;
    const artHeight = board.artHeight + smallRow;
    const height = TITLE + artHeight + PAD + Math.max(1, ...cells.map((c) => c.legendRows + c.lines.length)) * LINE + PAD;
    for (const [i, { card, legendRows, lines }] of cells.entries()) {
      const x = MARGIN + i * (cardWidth + GAP);
      under.push(`<rect x="${x}" y="${y}" width="${cardWidth}" height="${height}" rx="10" fill="${COLORS.card}" stroke="${COLORS.line}"/>`);
      under.push(`<rect x="${x + 1}" y="${y + TITLE}" width="${cardWidth - 2}" height="${artHeight}" fill="${card.background}"/>`);
      let tx = x + PAD;
      if (card.n !== undefined) {
        const badge = Math.max(34, widthOf(String(card.n), 20) + 16);
        shapes.push(`<rect x="${x + 6}" y="${y + 6}" width="${badge}" height="28" rx="7" fill="${COLORS.ink}"/>`, text(x + 6 + badge / 2, y + 27, String(card.n), 20, '#ffffff', 'font-weight="bold" text-anchor="middle"'));
        tx = x + 6 + badge + 10;
      }
      const status = card.status ?? '';
      const statusWidth = status ? widthOf(status, 14) + 8 : 0;
      shapes.push(text(tx, y + 26, fitText(card.title, x + cardWidth - PAD - statusWidth - tx, 17), 17, COLORS.ink, 'font-weight="bold"'));
      if (card.status) shapes.push(text(x + cardWidth - PAD, y + 26, status, 14, COLORS[card.status === 'approved' ? 'ok' : card.status === 'rejected' ? 'bad' : 'pending'], 'text-anchor="end"'));

      const ink = inkOn(card.background);
      const actual = card.actual ? await fit(card.actual, inner, board.artHeight - 34, 1) : undefined;
      const side = actual ? Math.max(actual.width, 24) + 12 : 0;
      if (actual) {
        const left = x + cardWidth - PAD - (side - 12) / 2 - actual.width / 2;
        art.push({ input: actual.input, left: Math.round(left), top: Math.round(y + TITLE + board.artHeight - 28 - actual.height) });
        shapes.push(text(left + actual.width / 2, y + TITLE + board.artHeight - 8, '1x', 13, ink, 'text-anchor="middle"'));
      }
      const slot = (inner - side) / Math.max(1, card.pictures.length);
      const captions = card.pictures.some((p) => p.caption) ? 22 : 0;
      for (const [k, picture] of card.pictures.entries()) {
        const [w, h] = [Math.floor(slot - 8), board.artHeight - 16 - captions];
        const placed = await fit(picture.image, w, h, card.maxZoom ?? 1);
        const left = Math.round(x + PAD + slot * k + (slot - placed.width) / 2);
        art.push({ input: placed.input, left, top: Math.round(y + TITLE + 8 + (h - placed.height) / 2) });
        if (picture.caption) shapes.push(text(x + PAD + slot * (k + 0.5), y + TITLE + board.artHeight - 8, fitText(picture.caption, slot - 8, 14), 14, ink, 'text-anchor="middle"'));
      }
      let sx = x + PAD;
      for (const picture of card.small ?? []) {
        const placed = await fit(picture.image, inner, SMALL, 1);
        const cell = Math.max(placed.width, picture.caption ? widthOf(picture.caption, 13) : 0);
        if (sx + cell > x + cardWidth - PAD + 1) break;
        art.push({ input: placed.input, left: Math.round(sx + (cell - placed.width) / 2), top: Math.round(y + TITLE + board.artHeight + SMALL - placed.height) });
        if (picture.caption) shapes.push(text(sx + cell / 2, y + TITLE + board.artHeight + SMALL + 18, picture.caption, 13, ink, 'text-anchor="middle"'));
        sx += cell + 12;
      }
      const below = y + TITLE + artHeight + PAD + 12;
      for (const [k, line] of (card.legend ?? []).entries()) shapes.push(text(x + PAD + (k % 2) * (inner / 2), below + Math.floor(k / 2) * LINE, fitText(line.text, inner / 2 - 8, 14), 14, line.color ?? COLORS.muted));
      for (const [k, line] of lines.entries()) shapes.push(text(x + PAD, below + (legendRows + k) * LINE, line.text, 14, line.color ?? COLORS.muted));
    }
    y += height + GAP;
  }
  const height = y - GAP + MARGIN;
  const svg = (content: string[]) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${content.join('')}</svg>`);
  await sharp({ create: { width, height, channels: 3, background: COLORS.page } })
    .composite([{ input: svg(under), left: 0, top: 0 }, ...art, { input: svg(shapes), left: 0, top: 0 }])
    .png()
    .toFile(file);
}

/** Multiplies the art by a colour and keeps its alpha, as a game engine does. */
export async function tinted(image: string | Buffer, color: string): Promise<Buffer> {
  const raster = await readRaster(image);
  const { r, g, b } = parseHex(color);
  for (let i = 0; i < raster.data.length; i += 4) {
    raster.data[i] = Math.round((raster.data[i]! * r) / 255);
    raster.data[i + 1] = Math.round((raster.data[i + 1]! * g) / 255);
    raster.data[i + 2] = Math.round((raster.data[i + 2]! * b) / 255);
  }
  return toSharp(raster).png().toBuffer();
}
