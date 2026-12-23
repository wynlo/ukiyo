import fs from 'node:fs';
import path from 'node:path';
import { toSharp, type Raster } from './raster.js';
import { emptyRaster } from './texture.js';
import { frameRow } from './surface.js';
import { bleedIso, BLOCK, CORNERS, paste } from './tileset.js';

/** Writes tile art to the atlas folder. A tilemap needs a regular grid, and a texture that repeats needs its own image, so neither goes into a sprite atlas. */

/** Copies of a tile's edge px around it, so a filtered or scaled draw does not take px of the next tile. */
export const EXTRUDE = 2;
const COLUMNS = 4;

type Common = {
  /** The target: the name of the files and of the frames. */
  name: string;
  /** Atlas group. `ukiyo stale` reads the ship scale of the group. */
  group: string;
  /** Atlas px per CSS px. */
  scale: number;
};
export type TextureSheet = Common & {
  image: Raster;
  detail?: number;
  /** The frames of a surface that moves, each the size of `image`, and the time one frame shows. */
  animation?: { frames: Raster[]; durationMs: number };
  /** The noise of the surface, for a game that moves the pixels itself. */
  noise?: Raster;
  /** The light lines of shallow water, a texture that repeats. */
  caustics?: Raster;
};
export type TileSheet = Common & {
  view: 'top-down' | 'front' | 'side' | 'isometric';
  /** By corner mask, and then the face tiles or the raised block if there are any. */
  tiles: { name: string; image: Raster }[];
  /** The px of an isometric tile above its diamond. */
  depth: number;
  /** Of a front view: how tall the face is, in tiles. */
  height?: number;
  upper: { name: string; color: string };
  /** Not on a side view: the lower corners are empty. */
  lower?: { name: string; color: string };
};
export type SheetResult = { png: string; json: string; width: number; height: number; frames: string[] };

const frameOf = (x: number, y: number, w: number, h: number, extra: object = {}) => ({
  frame: { x, y, w, h },
  rotated: false,
  trimmed: false,
  spriteSourceSize: { x: 0, y: 0, w, h },
  sourceSize: { w, h },
  pivot: { x: 0, y: 0 },
  anchor: { x: 0, y: 0 },
  content: { x: 0, y: 0, w, h },
  ...extra,
});

const writeJson = (file: string, value: object): void => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

const metaOf = (sheet: Common, image: Raster) => ({ app: 'ukiyo', version: '1', image: `${sheet.name}.png`, format: 'RGBA8888', size: { w: image.width, h: image.height }, scale: String(sheet.scale), group: sheet.group });

export async function writeTexture(sheet: TextureSheet, dir: string): Promise<SheetResult> {
  fs.mkdirSync(dir, { recursive: true });
  const [png, json] = [path.join(dir, `${sheet.name}.png`), path.join(dir, `${sheet.name}.json`)];
  const { width, height } = sheet.image;
  await toSharp(sheet.image).png({ compressionLevel: 9 }).toFile(png);
  // The frames are one row in a file of their own: `<name>.png` stays one tile that repeats.
  const [anim, noise, caustics] = [path.join(dir, `${sheet.name}-anim.png`), path.join(dir, `${sheet.name}-noise.png`), path.join(dir, `${sheet.name}-caustics.png`)];
  for (const file of [anim, noise, caustics]) fs.rmSync(file, { force: true });
  if (sheet.caustics) await toSharp(sheet.caustics).png({ compressionLevel: 9 }).toFile(caustics);
  if (sheet.animation) await toSharp(frameRow(sheet.animation.frames)).png({ compressionLevel: 9 }).toFile(anim);
  if (sheet.noise) await toSharp(sheet.noise).png({ compressionLevel: 9 }).toFile(noise);
  const texture = {
    repeat: true,
    ...(sheet.animation ? { animation: { image: path.basename(anim), frames: sheet.animation.frames.length, frameWidth: width, frameHeight: height, durationMs: sheet.animation.durationMs } } : {}),
    ...(sheet.noise ? { noise: { image: path.basename(noise), size: sheet.noise.width } } : {}),
    ...(sheet.caustics ? { caustics: { image: path.basename(caustics), size: sheet.caustics.width } } : {}),
  };
  writeJson(json, { frames: { [sheet.name]: frameOf(0, 0, width, height, sheet.detail !== undefined && sheet.detail < 1 ? { detail: sheet.detail } : {}) }, meta: { ...metaOf(sheet, sheet.image), texture } });
  return { png, json, width, height, frames: [sheet.name] };
}

/** The Wang id of a mask, in Tiled's order: top, top right, right, bottom right, bottom, bottom left, left, top left. */
export function wangId(mask: number, hasLower: boolean): number[] {
  const [upper, lower] = [1, hasLower ? 2 : 0];
  const color = (bit: number) => (mask & bit ? upper : lower);
  return [0, color(CORNERS.topRight), 0, color(CORNERS.bottomRight), 0, color(CORNERS.bottomLeft), 0, color(CORNERS.topLeft)];
}

/** The frames of the face tiles, one entry per row from the top. */
const faceFrames = (names: string[]): { left: string; middle: string; right: string }[] => Array.from({ length: Math.floor((names.length - 16) / 3) }, (_, row) => ({ left: names[16 + row * 3]!, middle: names[17 + row * 3]!, right: names[18 + row * 3]! }));

export async function writeTileset(sheet: TileSheet, dir: string): Promise<SheetResult> {
  fs.mkdirSync(dir, { recursive: true });
  const [png, json, tsj] = ['png', 'json', 'tsj'].map((type) => path.join(dir, `${sheet.name}.${type}`)) as [string, string, string];
  const { width: w, height: h } = sheet.tiles[0]!.image;
  const [margin, spacing] = [EXTRUDE, EXTRUDE * 2];
  const rows = Math.ceil(sheet.tiles.length / COLUMNS);
  const image = emptyRaster(COLUMNS * (w + spacing), rows * (h + spacing));
  const frames: Record<string, object> = {};
  for (const [i, tile] of sheet.tiles.entries()) {
    const [x, y] = [margin + (i % COLUMNS) * (w + spacing), margin + Math.floor(i / COLUMNS) * (h + spacing)];
    paste(image, extrude(sheet.view === 'isometric' ? bleedIso(tile.image) : tile.image), x - EXTRUDE, y - EXTRUDE);
    frames[`${sheet.name}/${tile.name}`] = frameOf(x, y, w, h);
  }
  await toSharp(image).png({ compressionLevel: 9 }).toFile(png);
  const names = Object.keys(frames);
  const block = sheet.tiles.findIndex((tile) => tile.name === BLOCK);
  writeJson(json, {
    frames,
    meta: {
      ...metaOf(sheet, image),
      tileset: {
        view: sheet.view,
        tileWidth: w,
        tileHeight: h,
        margin,
        spacing,
        columns: COLUMNS,
        corners: CORNERS,
        upper: sheet.upper.name,
        lower: sheet.lower?.name ?? null,
        // The frame of each corner mask. The tile index in the image is the mask.
        frames: names.slice(0, 16),
        ...(sheet.view === 'isometric' ? { depth: sheet.depth } : {}),
        ...(sheet.height !== undefined ? { height: sheet.height, faces: faceFrames(names) } : {}),
        ...(block >= 0 ? { block: names[block] } : {}),
      },
    },
  });
  writeJson(tsj, {
    type: 'tileset',
    version: '1.10',
    tiledversion: '1.10.2',
    name: sheet.name,
    image: `${sheet.name}.png`,
    imagewidth: image.width,
    imageheight: image.height,
    columns: COLUMNS,
    tilecount: sheet.tiles.length,
    tilewidth: w,
    tileheight: h,
    margin,
    spacing,
    ...(sheet.view === 'isometric' ? { grid: { orientation: 'isometric', width: w, height: w / 2 } } : {}),
    wangsets: [
      {
        name: sheet.name,
        type: 'corner',
        tile: 15,
        colors: [{ name: sheet.upper.name, color: sheet.upper.color, probability: 1, tile: 15 }, ...(sheet.lower ? [{ name: sheet.lower.name, color: sheet.lower.color, probability: 1, tile: 0 }] : [])],
        // A tile with no colour on any corner is no part of the set: the empty tile of a side view.
        wangtiles: Array.from({ length: 16 }, (_, mask) => ({ tileid: mask, wangid: wangId(mask, Boolean(sheet.lower)) })).filter((tile) => tile.wangid.some(Boolean)),
      },
    ],
  });
  return { png, json, width: image.width, height: image.height, frames: names };
}

/** A tile with its edge px repeated on every side. */
export function extrude(tile: Raster): Raster {
  const out = emptyRaster(tile.width + EXTRUDE * 2, tile.height + EXTRUDE * 2);
  for (let y = 0; y < out.height; y += 1) {
    const sy = Math.min(tile.height - 1, Math.max(0, y - EXTRUDE));
    for (let x = 0; x < out.width; x += 1) {
      const i = (sy * tile.width + Math.min(tile.width - 1, Math.max(0, x - EXTRUDE))) * 4;
      tile.data.copy(out.data, (y * out.width + x) * 4, i, i + 4);
    }
  }
  return out;
}

/** The average colour of a texture, for the terrain colour in Tiled. */
export function averageColor(image: Raster): string {
  const sum = [0, 0, 0];
  let count = 0;
  for (let i = 0; i < image.data.length; i += 4) {
    if (image.data[i + 3]! < 128) continue;
    for (let c = 0; c < 3; c += 1) sum[c]! += image.data[i + c]!;
    count += 1;
  }
  return `#${sum.map((v) => Math.round(v / Math.max(1, count)).toString(16).padStart(2, '0')).join('')}`;
}
