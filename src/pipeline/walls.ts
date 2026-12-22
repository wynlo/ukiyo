import fs from 'node:fs';
import path from 'node:path';
import { splitRef, type IsoWallTarget } from '../manifest.js';
import { readMeta, stagePath, type TargetMeta } from '../meta.js';
import { readRaster, toSharp, writePng } from '../ops/raster.js';
import { toWall, wallPivot, wallSize } from '../ops/iso.js';
import { cellPx, isoOf } from '../view.js';
import type { Core } from './core.js';

export type WallSteps = ReturnType<typeof createWallSteps>;

/** Width:height of a front-facing panel that keeps its shape on a wall. A cell edge is `cell / √2` long, and the camera shows 87% of a height. */
function panelRatio(length: number, height: number, cell: number): number {
  return ((length * cell) / Math.SQRT2) / (height / Math.cos(Math.PI / 6));
}

/** The two back walls of a room, made from one front-facing panel (`iso-wall`). No image is generated. */
export function createWallSteps(core: Core) {
  const { config, byName, emit, scaleFor } = core;

  /** Writes `left` and `right` and their meta. Returns the summary line. */
  const finalizeWall = async (target: IsoWallTarget, meta: TargetMeta): Promise<string> => {
    const [name, asset] = splitRef(target.base);
    const file = stagePath(config, name, 'final', asset);
    if (!fs.existsSync(file)) throw new Error(`base ${target.base} has no final yet; run \`ukiyo final ${name}\` first.`);
    const scale = scaleFor(target);
    const cell = cellPx(config, scale);
    const height = Math.round((target.height ?? config.kinds[target.kind]?.height ?? 2) * config.atlas.unit * scale);
    const size = wallSize(target.length, height, cell);
    const base = await readRaster(file);
    // A panel resized to the wall first, so that each column then moves by whole px.
    const panel = await readRaster(await toSharp(base).resize(size.width, height, { fit: 'fill', kernel: 'lanczos3' }).png().toBuffer());
    // The base can be enlarged itself: count only the px its source fills.
    const from = readMeta(config, byName.get(name)!).assets[asset];
    const room = Math.min((base.width * (from?.detail ?? 1)) / size.width, (base.height * (from?.detail ?? 1)) / height);
    const detail = room < 0.99 ? Math.round(room * 1000) / 1000 : 1;
    for (const side of ['left', 'right'] as const) {
      const wall = toWall(panel, side, side === 'left' ? target.shade : 0);
      const out = stagePath(config, target.target, 'final', side);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      await writePng(wall, out);
      meta.assets[side] = {
        ...meta.assets[side]!,
        width: wall.width,
        height: wall.height,
        content: { x: 0, y: 0, width: wall.width, height: wall.height },
        anchor: wallPivot(side, wall.width, wall.height),
        iso: isoOf(config, target, side),
        tint: from?.tint,
        detail,
        sourceScale: Math.round(room * 1000) / 1000,
      };
    }
    const ratio = panelRatio(target.length, height, cell);
    const stretch = base.width / base.height / ratio;
    meta.warnings = [];
    if (stretch > 1.25 || stretch < 0.8) meta.warnings.push(`the base is ${base.width}x${base.height}, but this wall needs a panel of about ${ratio.toFixed(2)}:1. The art is stretched: change the aspect of ${name}, or "length" or "height".`);
    if (detail < 0.95) meta.warnings.push(`the base fills ${Math.round(detail * 100)}% of the wall's px, so the wall is soft. Set a larger "width" on ${name}.`);
    for (const message of meta.warnings) emit({ type: 'warn', step: 'final', target: target.target, message });
    return `left and right, ${size.width}x${size.height}`;
  };

  return { finalizeWall };
}
