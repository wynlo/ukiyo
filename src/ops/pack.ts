import fs from 'node:fs';
import path from 'node:path';
import { MaxRectsPacker } from 'maxrects-packer';
import sharp from 'sharp';
import type { PartMeta, RigClip } from '../meta.js';
import { fromWall, toWall, type IsoMeta } from './iso.js';
import { atlasLights, type LightPoint } from './lights.js';
import { flatNormal } from './maps.js';
import type { Emitter } from './particles.js';
import { readRaster, toSharp } from './raster.js';

export type PackInput = {
  /** Frame name in the atlas, e.g. "guest-fox/idle" or "counter". */
  name: string;
  file: string;
  width: number;
  height: number;
  anchor: { x: number; y: number };
  /** Runtime tint channel, written to the frame for the engine. */
  tint?: string;
  /** The art's box inside the image, before aspect padding. Default: the whole image. */
  content?: { x: number; y: number; width: number; height: number };
  /** A `split` output: its place on the base frame and its joint. Written to the frame as is. */
  part?: PartMeta;
  /** Light points in px of this image (`ops/lights.ts`). Written to the frame as shares of its content box. */
  lights?: LightPoint[];
  /** The share of the frame's pixels its source fills, when `final` enlarged it (`fitTo`). Written to the frame as is. */
  detail?: number;
  /** The most px the frame's longest side can have from its source without enlarging it. Written to the frame as is. */
  source?: number;
  /** Isometric art: its footprint and direction. Written to the frame. */
  iso?: IsoMeta;
  /** Water regions in px of this image. Written to the frame as shares of its content box. */
  water?: { x: number; y: number; width: number; height: number; fill: number }[];
  /** The materials of the art that the wind moves, when that review is approved. Written to the frame. */
  wind?: string[];
  /** PNGs of the size of `file`: the maps of this image. They go to the map sheets at the place of the frame. */
  maps?: { normal?: string; emissive?: string };
  /** An ellipse on the ground under the art, in px of this image. Written to the frame as shares of its content box. */
  shadow?: { x: number; y: number; rx: number; ry: number };
};

/** Water boxes as shares of the content box. */
function atlasWater(water: NonNullable<PackInput['water']>, content: { x: number; y: number; width: number; height: number }): NonNullable<PhaserFrame['water']> {
  const share = (value: number, size: number) => Math.round((value / Math.max(1, size)) * 10000) / 10000;
  return water.map((box) => ({ x: share(box.x - content.x, content.width), y: share(box.y - content.y, content.height), w: share(box.width, content.width), h: share(box.height, content.height), fill: box.fill }));
}

function atlasShadow(shadow: NonNullable<PackInput['shadow']>, content: { x: number; y: number; width: number; height: number }): NonNullable<PhaserFrame['shadow']> {
  const share = (value: number, size: number) => Math.round((value / Math.max(1, size)) * 10000) / 10000;
  return { x: share(shadow.x - content.x, content.width), y: share(shadow.y - content.y, content.height), rx: share(shadow.rx, content.width), ry: share(shadow.ry, content.height) };
}

/** The sheets of maps beside an atlas, by the end of their file name. */
const MAP_SHEETS = { normal: '_n', emissive: '_e' } as const;

export type PackOptions = {
  padding: number;
  maxSize: number;
  scale: number;
  /** The scale the finals were made at, when `scale` is a resampled ship scale (`atlas.shipScale`). Written to `meta.masterScale`. */
  masterScale?: number;
  quantize?: boolean;
  /** Power-of-two sheet size, for mipmaps on WebGL 1. */
  pot?: boolean;
  quality?: number;
  /** The width of a grid cell in atlas px. Written to `meta.iso.tile` when a frame is isometric. */
  isoTile?: number;
  /** Frame clips of the group, by target name. Written to `meta.animations`. */
  animations?: Record<string, AtlasClip>;
  /** Particle emitters of the group, by target name. Written to `meta.emitters`. */
  emitters?: Record<string, AtlasEmitter>;
};

/**
 * A frame clip. `frames` are frame names in play order. `blend` is how an
 * effect is drawn: `add` for light, `alpha` over what is behind it.
 */
/** An emitter with its particles: `frames` to choose from at random, or a `clip` of `meta.animations` that each particle plays. */
export type AtlasEmitter = Emitter & { frames?: string[]; clip?: string };

export type AtlasClip = { frames: string[]; fps: number; loop: boolean; blend?: 'add' | 'alpha' };

type PhaserFrame = {
  frame: { x: number; y: number; w: number; h: number };
  rotated: false;
  trimmed: false;
  spriteSourceSize: { x: number; y: number; w: number; h: number };
  sourceSize: { w: number; h: number };
  pivot: { x: number; y: number };
  anchor: { x: number; y: number };
  /**
   * The art's box inside the frame, in frame px. Smaller than the frame when
   * `final` padded the asset to its declared aspect ratio. For code that fits
   * the art itself to a box (a DOM icon, a nine-slice, a rig's part sizes).
   */
  content: { x: number; y: number; w: number; h: number };
  tint?: string;
  /** The share of the frame's pixels its source fills, when `final` enlarged the source. Absent when the source covers it. */
  detail?: number;
  /**
   * The most px the frame's longest side can have from its source without
   * enlarging it. A game guard compares it with the px a drawn size needs:
   * when it is enough, `ukiyo final --force` and `ukiyo pack` fix a small
   * frame; when it is not, the art must be generated again at a larger size.
   */
  source?: number;
  /**
   * A `split` output. `base` is the frame it belongs to; `x`, `y` place this
   * frame's top-left on it; `joint` is the point it turns about, in this
   * frame's px; `z` is the draw order (plate 0).
   */
  part?: PartMeta;
  /**
   * Where the picture gives off light: one point per lit region. `x` and `y`
   * are shares of the content box from its top-left, `radius` a share of its
   * width. `piece` names the split piece that carries the light.
   */
  lights?: ReturnType<typeof atlasLights>;
  /**
   * Water on the picture: one box per region. `x`, `y`, `w` and `h` are
   * shares of the content box, and `fill` the share of the box that is water.
   * For shimmer, and for the reflection of what stands over it.
   */
  water?: { x: number; y: number; w: number; h: number; fill: number }[];
  /** The materials of the art that the wind moves (`rig.wind.materials`). */
  wind?: string[];
  /** An ellipse on the ground under the art: its centre, and its half width and half height. `x` and `rx` are shares of the width of the content box, `y` and `ry` of its height. */
  shadow?: { x: number; y: number; rx: number; ry: number };
  /**
   * Isometric art. `footprint`: cells along the grid x and y axes, with the
   * pivot on its centre. `facing`: the direction the art faces. `flip`: the
   * direction it shows when it is mirrored. `wall`: a back wall, `length`
   * cells long, with the pivot on the lower end of the back corner. `tile`:
   * the width of a cell in this frame, when it is not `meta.iso.tile`.
   */
  iso?: IsoMeta;
};

/** A side of `px` resampled by `factor`: rounded, at least 1 px. */
export function shipSide(px: number, factor: number): number {
  return Math.max(1, Math.round(px * factor));
}

/** The scale a group ships at: `atlas.shipScale` for a group that packs at `atlas.scale`, else the group's own scale. */
export function shipScaleOf(atlas: { scale: number; shipScale?: number; groupScale: Record<string, number> }, group: string): { groupScale: number; shipScale: number } {
  const groupScale = atlas.groupScale[group] ?? atlas.scale;
  const ships = atlas.shipScale !== undefined && groupScale === atlas.scale && atlas.shipScale < groupScale;
  return { groupScale, shipScale: ships ? atlas.shipScale! : groupScale };
}

/** A px value scaled by `factor`, kept to 3 decimals so offsets stay sub-px exact. */
const scaled = (value: number, factor: number) => Math.round(value * factor * 1000) / 1000;


/**
 * Resamples each input by `factor` (`shipScale / groupScale`) into `dir`
 * and scales every px field to match: the size, the content box, the light
 * points, `source`, and the part's place, joint, base size and clip offsets.
 * `anchor` and `detail` are shares, so they stay. sharp premultiplies alpha
 * when it resizes, so edges do not take a dark fringe.
 */
export async function resampleInputs(inputs: PackInput[], factor: number, dir: string, baseFile?: (frame: string) => string | null): Promise<PackInput[]> {
  fs.mkdirSync(dir, { recursive: true });
  const out = await Promise.all(
    inputs.map(async (input, i) => {
      // A part snaps to the base's px grid: its edges are rounded on the base canvas, so the pieces of one
      // base tile it the way they do at the master scale and none reaches past the base's rounded size.
      const edges = input.part ? { x0: Math.round(input.part.x * factor), y0: Math.round(input.part.y * factor), x1: Math.round((input.part.x + input.width) * factor), y1: Math.round((input.part.y + input.height) * factor) } : null;
      const width = edges ? Math.max(1, edges.x1 - edges.x0) : shipSide(input.width, factor);
      const height = edges ? Math.max(1, edges.y1 - edges.y0) : shipSide(input.height, factor);
      const file = path.join(dir, `${i}.png`);
      const wall = input.iso?.wall;
      if (wall) return resampleWall(input, wall, factor, file);
      await sharp(input.file).resize(width, height, { fit: 'fill', kernel: 'lanczos3' }).png({ compressionLevel: 1 }).toFile(file);
      const fx = width / input.width;
      const fy = height / input.height;
      const content = input.content ? shipContent(input.content, input.part && edges ? { x: input.part.x, y: input.part.y, ...edges } : null, factor, width, height) : undefined;
      const part = input.part && edges ? scalePart(input.part, factor, edges) : undefined;
      return {
        ...input,
        file,
        width,
        height,
        ...(content ? { content } : {}),
        ...(part ? { part } : {}),
        ...(input.lights ? { lights: input.lights.map((l) => ({ ...l, x: l.x * fx, y: l.y * fy, radius: l.radius * fx })) } : {}),
        ...(input.water ? { water: input.water.map((box) => ({ ...box, x: box.x * fx, y: box.y * fy, width: box.width * fx, height: box.height * fy })) } : {}),
        ...(input.source !== undefined ? { source: Math.floor(input.source * factor) } : {}),
        ...(input.iso?.tile !== undefined ? { iso: { ...input.iso, tile: scaled(input.iso.tile, factor) } } : {}),
      };
    }),
  );
  if (baseFile) await closeSeams(out, inputs.map((input) => input.file), dir, baseFile);
  return out;
}

/** Resamples a wall as a flat panel, so its slanted edges still move by whole px and meet the floor tiles. */
async function resampleWall(input: PackInput, side: 'left' | 'right', factor: number, file: string): Promise<PackInput> {
  const width = scaled(input.width, factor);
  const height = scaled(input.height - input.width / 2, factor);
  if (width % 2 !== 0 || !Number.isInteger(height)) throw new Error(`the wall ${input.name} is ${width} px wide and ${height} px tall at the ship scale. Choose a "length", a "height" or an "atlas.shipScale" that gives an even width and a whole height.`);
  const panel = await toSharp(fromWall(await readRaster(input.file), side)).resize(width, height, { fit: 'fill', kernel: 'lanczos3' }).png().toBuffer();
  const wall = toWall(await readRaster(panel), side);
  await toSharp(wall).png({ compressionLevel: 1 }).toFile(file);
  return {
    ...input,
    file,
    width: wall.width,
    height: wall.height,
    content: { x: 0, y: 0, width: wall.width, height: wall.height },
    ...(input.lights ? { lights: input.lights.map((l) => ({ ...l, x: l.x * factor, y: l.y * factor, radius: l.radius * factor })) } : {}),
    ...(input.water ? { water: input.water.map((box) => ({ ...box, x: box.x * factor, y: box.y * factor, width: box.width * factor, height: box.height * factor })) } : {}),
    ...(input.source !== undefined ? { source: Math.floor(input.source * factor) } : {}),
  };
}

/** A piece whose opaque pixels are this far from the base on average, 0 to 255 per channel, is not cut from it. */
const ADDED_DIFFERENCE = 24;

type Raw = { data: Buffer; width: number; height: number };

const readRaw = async (file: string, width?: number, height?: number, kernel: 'lanczos3' | 'linear' = 'lanczos3'): Promise<Raw> => {
  const image = width && height ? sharp(file).resize(width, height, { fit: 'fill', kernel }) : sharp(file);
  const { data, info } = await image.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
};

/**
 * At the master scale a split's pieces and its plate do not overlap: each
 * pixel of the base is in one of them. Resampled apart, both cover the
 * pixels on a piece's edge in part, and drawn one over the other they cover
 * less than the base did, so a faint seam shows round the piece at rest.
 * Lanczos also rings to clear just outside a hard edge, and over a `fill`
 * plate that edge shows the repainted art behind the piece.
 *
 * This sets each piece's pixels that the master piece covers at all, short
 * of opaque ones, so that the parts drawn in `z` order give the resampled base again:
 * the cover the layers below lack, and over opaque layers the least cover
 * whose colour adds up to the base. Opaque piece pixels do not change. In a
 * piece's box, a plate pixel that no master piece covers, or that covers
 * more than the base (lanczos overshoot), takes the base's pixel. A split whose base or plate is not
 * found keeps the plain resample. So does a piece that is not in the base (`add`): the base's colour on
 * its edge would draw a line of the wall round a banner.
 */
async function closeSeams(inputs: PackInput[], masters: readonly string[], dir: string, baseFile: (frame: string) => string | null): Promise<void> {
  const splits = new Map<string, number[]>();
  inputs.forEach((input, i) => {
    if (input.part) splits.set(input.part.base, [...(splits.get(input.part.base) ?? []), i]);
  });
  await Promise.all(
    [...splits].map(async ([baseName, members]) => {
      const plateIndex = members.find((i) => inputs[i]!.part!.role === 'plate');
      if (plateIndex === undefined || !members.some((i) => inputs[i]!.part!.role === 'piece')) return;
      // The plate of a puppet or a rigged `parts` target is its own base: the limbs are not cut from it.
      if (inputs[plateIndex]!.name === baseName) return;
      const { baseWidth: W, baseHeight: H } = inputs[plateIndex]!.part!;
      const file = baseFile(baseName);
      if (!file || !fs.existsSync(file)) return;
      const base = await readRaw(file, W, H);
      if (base.width !== W || base.height !== H) return;
      // The layers drawn so far, premultiplied, on the base canvas.
      const below = new Float32Array(W * H * 4);
      const drawOn = (raw: Raw, ox: number, oy: number) => {
        for (let y = 0; y < raw.height; y += 1) {
          const by = oy + y;
          if (by < 0 || by >= H) continue;
          for (let x = 0; x < raw.width; x += 1) {
            const bx = ox + x;
            if (bx < 0 || bx >= W) continue;
            const q = (y * raw.width + x) * 4;
            const a = raw.data[q + 3]! / 255;
            if (a === 0) continue;
            const o = (by * W + bx) * 4;
            for (let c = 0; c < 3; c += 1) below[o + c] = (raw.data[q + c]! / 255) * a + below[o + c]! * (1 - a);
            below[o + 3] = a + below[o + 3]! * (1 - a);
          }
        }
      };
      const order = [...members].sort((a, b) => (inputs[a]!.part!.z ?? 0) - (inputs[b]!.part!.z ?? 0));
      const raws = new Map(await Promise.all(order.map(async (i) => [i, await readRaw(inputs[i]!.file)] as const)));
      // Where the master pieces cover nothing, the master plate is the base; on its own the plate rings at its
      // edges (over and under the base). Inside each piece's box such plate pixels take the base's pixel. So does a
      // plate pixel that covers more than the base: no piece over it can give the base back.
      const covers = new Map(await Promise.all(order.filter((i) => inputs[i]!.part!.role === 'piece').map(async (i) => [i, await readRaw(masters[i]!, raws.get(i)!.width, raws.get(i)!.height, 'linear')] as const)));
      const covered = new Uint8Array(W * H);
      for (const [i, cover] of covers) {
        const part = inputs[i]!.part!;
        for (let y = 0; y < cover.height; y += 1)
          for (let x = 0; x < cover.width; x += 1) {
            const bx = part.x + x;
            const by = part.y + y;
            if (bx >= 0 && by >= 0 && bx < W && by < H && cover.data[(y * cover.width + x) * 4 + 3]! > 0) covered[by * W + bx] = 1;
          }
      }
      const plateRaw = raws.get(plateIndex)!;
      const platePart = inputs[plateIndex]!.part!;
      let plateChanged = false;
      for (const i of covers.keys()) {
        const part = inputs[i]!.part!;
        const own = raws.get(i)!;
        for (let y = -1; y <= own.height; y += 1)
          for (let x = -1; x <= own.width; x += 1) {
            const bx = part.x + x;
            const by = part.y + y;
            const px = bx - platePart.x;
            const py = by - platePart.y;
            if (bx < 0 || by < 0 || bx >= W || by >= H || px < 0 || py < 0 || px >= plateRaw.width || py >= plateRaw.height) continue;
            const o = (by * W + bx) * 4;
            const p = (py * plateRaw.width + px) * 4;
            if (covered[by * W + bx] && plateRaw.data[p + 3]! <= base.data[o + 3]! + 2) continue;
            if (plateRaw.data.subarray(p, p + 4).every((v, c) => v === base.data[o + c])) continue;
            for (let c = 0; c < 4; c += 1) plateRaw.data[p + c] = base.data[o + c]!;
            plateChanged = true;
          }
      }
      if (plateChanged) {
        const out = path.join(dir, `${plateIndex}-seam.png`);
        await sharp(plateRaw.data, { raw: { width: plateRaw.width, height: plateRaw.height, channels: 4 } }).png({ compressionLevel: 1 }).toFile(out);
        inputs[plateIndex] = { ...inputs[plateIndex]!, file: out };
      }
      // A piece that `add` painted is not in the base: its opaque pixels do not match it.
      const added = (i: number): boolean => {
        const part = inputs[i]!.part!;
        const own = raws.get(i)!;
        let sum = 0;
        let count = 0;
        for (let y = 0; y < own.height; y += 1)
          for (let x = 0; x < own.width; x += 1) {
            const bx = part.x + x;
            const by = part.y + y;
            const q = (y * own.width + x) * 4;
            if (own.data[q + 3]! < 255 || bx < 0 || by < 0 || bx >= W || by >= H) continue;
            const o = (by * W + bx) * 4;
            count += 1;
            if (base.data[o + 3]! < 128) sum += 255;
            else for (let c = 0; c < 3; c += 1) sum += Math.abs(own.data[q + c]! - base.data[o + c]!) / 3;
          }
        return count > 0 && sum / count > ADDED_DIFFERENCE;
      };
      for (const i of order) {
        const input = inputs[i]!;
        const part = input.part!;
        const own = raws.get(i)!;
        if (part.role === 'piece' && added(i)) continue;
        if (part.role === 'piece') {
          // Pixels to solve: the ones the master piece covers at all (a resample without ringing), short of opaque.
          const cover = covers.get(i)!;
          const solve: number[] = [];
          for (let y = 0; y < own.height; y += 1)
            for (let x = 0; x < own.width; x += 1) {
              const q = (y * own.width + x) * 4;
              if (own.data[q + 3]! < 255 && (own.data[q + 3]! > 0 || cover.data[q + 3]! > 0)) solve.push(x, y);
            }
          let changed = false;
          for (let k = 0; k < solve.length; k += 2) {
            const x = solve[k]!;
            const y = solve[k + 1]!;
            const bx = part.x + x;
            const by = part.y + y;
            if (bx < 0 || by < 0 || bx >= W || by >= H) continue;
            const q = (y * own.width + x) * 4;
            const o = (by * W + bx) * 4;
            const aQ = own.data[q + 3]! / 255;
            const aB = base.data[o + 3]! / 255;
            const aP = below[o + 3]!;
            const bc = [0, 1, 2].map((c) => (base.data[o + c]! / 255) * aB);
            const pc = [0, 1, 2].map((c) => below[o + c]!);
            let a: number;
            if (aP < 0.999) {
              // Layers below that cover more than the base cannot be fixed by a piece over them.
              if (aB <= aP) continue;
              a = Math.min(1, (aB - aP) / (1 - aP));
            } else {
              a = aQ;
              for (let c = 0; c < 3; c += 1) {
                if (bc[c]! < pc[c]! && pc[c]! > 0) a = Math.max(a, 1 - bc[c]! / pc[c]!);
                else if (bc[c]! > pc[c]! && pc[c]! < 1) a = Math.max(a, (bc[c]! - pc[c]!) / (1 - pc[c]!));
              }
              a = Math.min(1, a);
            }
            if (a < 1 / 255) continue;
            // Premultiplied: piece + below x (1 - a) = base.
            for (let c = 0; c < 3; c += 1) own.data[q + c] = Math.round(Math.min(1, Math.max(0, (bc[c]! - pc[c]! * (1 - a)) / a)) * 255);
            own.data[q + 3] = Math.round(a * 255);
            changed = true;
          }
          if (changed) {
            const out = path.join(dir, `${i}-seam.png`);
            await sharp(own.data, { raw: { width: own.width, height: own.height, channels: 4 } }).png({ compressionLevel: 1 }).toFile(out);
            inputs[i] = { ...input, file: out };
          }
        }
        drawOn(own, part.x, part.y);
      }
    }),
  );
}

/**
 * A content box resampled by `factor`. A part's box is rounded on its base's
 * grid (`grid`: the part's place and snapped edges), so a plate's art ends on
 * the base's rounded edge. Any other box is scaled with its frame.
 */
function shipContent(c: NonNullable<PackInput['content']>, grid: { x: number; y: number; x0: number; y0: number } | null, factor: number, width: number, height: number): NonNullable<PackInput['content']> {
  if (grid) {
    const x = Math.round((grid.x + c.x) * factor) - grid.x0;
    const y = Math.round((grid.y + c.y) * factor) - grid.y0;
    return { x, y, width: Math.max(1, Math.round((grid.x + c.x + c.width) * factor) - grid.x0 - x), height: Math.max(1, Math.round((grid.y + c.y + c.height) * factor) - grid.y0 - y) };
  }
  const x = Math.min(width - 1, Math.round(c.x * factor));
  const y = Math.min(height - 1, Math.round(c.y * factor));
  return { x, y, width: Math.max(1, Math.min(width - x, Math.round(c.width * factor))), height: Math.max(1, Math.min(height - y, Math.round(c.height * factor))) };
}

/** A part's px fields scaled by `factor`: its place (the snapped `edges`), joint, base size and the `dx`/`dy` of its clips. */
function scalePart(part: PartMeta, factor: number, edges: { x0: number; y0: number }): PartMeta {
  const onScale = (clip: RigClip): RigClip => ({
    ...clip,
    keys: Object.fromEntries(Object.entries(clip.keys).map(([piece, keys]) => [piece, keys.map((key) => ({ ...key, ...(key.dx !== undefined ? { dx: scaled(key.dx, factor) } : {}), ...(key.dy !== undefined ? { dy: scaled(key.dy, factor) } : {}) }))])),
  });
  const animations = part.animations ? Object.fromEntries(Object.entries(part.animations).map(([name, clip]) => [name, onScale(clip)])) : undefined;
  const onFrame = (at: { x: number; y: number }) => ({ x: scaled(part.x + at.x, factor) - edges.x0, y: scaled(part.y + at.y, factor) - edges.y0 });
  return {
    ...part,
    baseWidth: shipSide(part.baseWidth, factor),
    baseHeight: shipSide(part.baseHeight, factor),
    x: edges.x0,
    y: edges.y0,
    // The joint stays on the same point of the base canvas.
    joint: onFrame(part.joint),
    ...(animations ? { animations } : {}),
    ...(part.bend ? { bend: { ...part.bend, from: onFrame(part.bend.from), to: onFrame(part.bend.to) } } : {}),
    ...(part.turn ? { turn: { ...part.turn, offset: { x: scaled(part.turn.offset.x, factor), y: scaled(part.turn.offset.y, factor) }, clips: { side: onScale(part.turn.clips.side), front: onScale(part.turn.clips.front) } } } : {}),
  };
}

export type PackResult = { png: string; json: string; width: number; height: number; frames: string[]; skipped: string[] };

/**
 * Pack into one PNG + one JSON in the TexturePacker "JSON hash" layout, which
 * Phaser loads with `this.load.atlas`. `pivot` sets Phaser's custom pivot per
 * frame; `anchor` is the same value for other engines.
 */
type PackRect = { name: string; file: string; anchor: { x: number; y: number }; water?: PackInput['water']; wind?: string[]; maps?: PackInput['maps']; shadow?: PackInput['shadow']; tint?: string; detail?: number; source?: number; content?: PackInput['content']; part?: PartMeta; lights?: LightPoint[]; iso?: IsoMeta; width: number; height: number; x: number; y: number };

function rectsOf(inputs: PackInput[]): PackRect[] {
  return inputs.map((input) => ({ width: input.width, height: input.height, name: input.name, file: input.file, anchor: input.anchor, tint: input.tint, detail: input.detail, source: input.source, content: input.content, part: input.part, lights: input.lights, iso: input.iso, water: input.water, wind: input.wind, maps: input.maps, shadow: input.shadow, x: 0, y: 0 }));
}

/**
 * The power-of-two sheet sizes up to `maxSize`, smallest area first; at the
 * same area the squarer one first, then the wider one.
 */
export function potSizes(maxSize: number): Array<[number, number]> {
  const sides: number[] = [];
  for (let side = 1; side <= maxSize; side *= 2) sides.push(side);
  const sizes: Array<[number, number]> = [];
  for (const width of sides) for (const height of sides) sizes.push([width, height]);
  return sizes.sort((a, b) => a[0] * a[1] - b[0] * b[1] || Math.abs(Math.log2(a[0] / a[1])) - Math.abs(Math.log2(b[0] / b[1])) || b[0] - a[0]);
}

/**
 * Packs into the smallest power-of-two sheet that holds every frame. A
 * growing bin is rounded up to a power of two on each side, so a pack just
 * past a power of two doubled the sheet: 2048x4096 for frames that fit in
 * 2048x2048. GPU memory is the sheet's size, not its content's. Returns
 * `null` when no sheet up to `maxSize` holds them.
 */
function packSmallestPot(inputs: PackInput[], options: PackOptions): MaxRectsPacker<PackRect> | null {
  const need = inputs.reduce((sum, input) => sum + input.width * input.height, 0);
  for (const [width, height] of potSizes(options.maxSize)) {
    if (width * height < need) continue;
    if (inputs.some((input) => input.width > width || input.height > height)) continue;
    const packer = new MaxRectsPacker<PackRect>(width, height, options.padding, { smart: false, pot: false, square: false, allowRotation: false });
    packer.addArray(rectsOf(inputs));
    if (packer.bins.length === 1 && packer.bins[0]!.rects.length === inputs.length) {
      // The fixed bin reports its used size; the sheet is the whole power-of-two size.
      packer.bins[0]!.width = width;
      packer.bins[0]!.height = height;
      return packer;
    }
  }
  return null;
}

export async function packAtlas(group: string, inputs: PackInput[], outDir: string, options: PackOptions): Promise<PackResult> {
  let packer = options.pot === true ? packSmallestPot(inputs, options) : null;
  if (!packer) {
    packer = new MaxRectsPacker<PackRect>(options.maxSize, options.maxSize, options.padding, { smart: true, pot: options.pot === true, square: false, allowRotation: false });
    for (const rect of rectsOf(inputs)) packer.add(rect);
  }
  const bin = packer.bins[0];
  if (!bin) {
    throw new Error(`Nothing to pack for group "${group}"`);
  }
  const skipped = packer.bins.slice(1).flatMap((b) => b.rects.map((r) => r.name));
  // A frame that does not fit is never dropped: the old atlas stays, and the group must be split or scaled down.
  if (skipped.length > 0) {
    throw new Error(
      `Group "${group}" does not fit in ${options.maxSize}x${options.maxSize} at scale ${options.scale}: ${skipped.length} frames left over (${skipped.slice(0, 5).join(', ')}${skipped.length > 5 ? ', ...' : ''}). Split the group into two atlas groups. The atlas was not written.`,
    );
  }
  const width = bin.width;
  const height = bin.height;
  const composites = bin.rects.map((rect) => ({ input: rect.file, left: rect.x, top: rect.y }));
  fs.mkdirSync(outDir, { recursive: true });
  const png = path.join(outDir, `${group}.png`);
  const json = path.join(outDir, `${group}.json`);
  await sharp({ create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite(composites)
    .png(options.quantize !== true ? { compressionLevel: 9 } : { compressionLevel: 9, palette: true, quality: options.quality ?? 90, effort: 8 })
    .toFile(png);
  // A map sheet has every frame at its place in the atlas. A frame with no normal map faces the viewer.
  const maps: Partial<Record<keyof typeof MAP_SHEETS, string>> = {};
  for (const kind of Object.keys(MAP_SHEETS) as (keyof typeof MAP_SHEETS)[]) {
    const sheet = path.join(outDir, `${group}${MAP_SHEETS[kind]}.png`);
    fs.rmSync(sheet, { force: true });
    if (!bin.rects.some((rect) => rect.maps?.[kind])) continue;
    const parts: { input: string | Buffer; left: number; top: number }[] = [];
    for (const rect of bin.rects) {
      const own = rect.maps?.[kind];
      if (own) parts.push({ input: own, left: rect.x, top: rect.y });
      else if (kind === 'normal') parts.push({ input: await toSharp(flatNormal(await readRaster(rect.file))).png().toBuffer(), left: rect.x, top: rect.y });
    }
    await sharp({ create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).composite(parts).png({ compressionLevel: 9 }).toFile(sheet);
    maps[kind] = path.basename(sheet);
  }
  const frames: Record<string, PhaserFrame> = {};
  for (const rect of [...bin.rects].sort((a, b) => a.name.localeCompare(b.name))) {
    frames[rect.name] = {
      frame: { x: rect.x, y: rect.y, w: rect.width, h: rect.height },
      rotated: false,
      trimmed: false,
      spriteSourceSize: { x: 0, y: 0, w: rect.width, h: rect.height },
      sourceSize: { w: rect.width, h: rect.height },
      pivot: rect.anchor,
      anchor: rect.anchor,
      content: rect.content ? { x: rect.content.x, y: rect.content.y, w: rect.content.width, h: rect.content.height } : { x: 0, y: 0, w: rect.width, h: rect.height },
      ...(rect.tint ? { tint: rect.tint } : {}),
      ...(rect.detail !== undefined && rect.detail < 1 ? { detail: rect.detail } : {}),
      ...(rect.source !== undefined ? { source: rect.source } : {}),
      ...(rect.part ? { part: rect.part } : {}),
      ...(rect.iso ? { iso: rect.iso } : {}),
      ...(rect.lights?.length ? { lights: atlasLights(rect.lights, rect.content ?? { x: 0, y: 0, width: rect.width, height: rect.height }) } : {}),
      ...(rect.water?.length ? { water: atlasWater(rect.water, rect.content ?? { x: 0, y: 0, width: rect.width, height: rect.height }) } : {}),
      ...(rect.wind?.length ? { wind: rect.wind } : {}),
      ...(rect.shadow ? { shadow: atlasShadow(rect.shadow, rect.content ?? { x: 0, y: 0, width: rect.width, height: rect.height }) } : {}),
    };
  }
  const document = {
    frames,
    meta: {
      app: 'ukiyo',
      version: '1',
      image: `${group}.png`,
      format: 'RGBA8888',
      size: { w: width, h: height },
      scale: String(options.scale),
      ...(options.masterScale !== undefined && options.masterScale !== options.scale ? { masterScale: String(options.masterScale) } : {}),
      ...(options.isoTile !== undefined && bin.rects.some((rect) => rect.iso) ? { iso: { tile: options.isoTile } } : {}),
      ...(options.animations && Object.keys(options.animations).length > 0 ? { animations: options.animations } : {}),
      ...(Object.keys(maps).length > 0 ? { maps } : {}),
      ...(options.emitters && Object.keys(options.emitters).length > 0 ? { emitters: options.emitters } : {}),
    },
  };
  fs.writeFileSync(json, `${JSON.stringify(document, null, 2)}\n`);
  return { png, json, width, height, frames: Object.keys(frames), skipped };
}

/** Frame names already present in the atlas JSON files under `dir`. */
export function packedFrameNames(dir: string): Set<string> {
  const names = new Set<string>();
  if (!fs.existsSync(dir)) return names;
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.json')) continue;
    try {
      const doc = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) as { frames?: Record<string, unknown> };
      for (const name of Object.keys(doc.frames ?? {})) names.add(name);
    } catch {
      // ignore unreadable files
    }
  }
  return names;
}

/** The frame names in one atlas JSON, or an empty set when the atlas does not exist yet. */
export function shippedFrames(json: string): Set<string> {
  if (!fs.existsSync(json)) return new Set();
  try {
    const doc = JSON.parse(fs.readFileSync(json, 'utf8')) as { frames?: Record<string, unknown> };
    return new Set(Object.keys(doc.frames ?? {}));
  } catch {
    return new Set();
  }
}
