import sharp, { type OverlayOptions } from 'sharp';

export type SheetEntry = { name: string; file: string; width: number; height: number };

/** A contact sheet: every frame side by side on the style background. */
export async function contactSheet(entries: SheetEntry[], outFile: string, background: string): Promise<void> {
  if (entries.length === 0) return;
  const gap = 16;
  const cellH = Math.max(...entries.map((e) => e.height)) + gap * 2;
  const width = entries.reduce((sum, e) => sum + e.width + gap, gap);
  const composites: OverlayOptions[] = [];
  let x = gap;
  for (const entry of entries) {
    composites.push({ input: entry.file, left: x, top: gap + Math.round((cellH - gap * 2 - entry.height)) });
    x += entry.width + gap;
  }
  await sharp({ create: { width, height: cellH, channels: 4, background } })
    .composite(composites)
    .png()
    .toFile(outFile);
}
