import type { ResolvedConfig, View } from './config.js';
import { isDerived, isRoom, isTileArt, splitRef, type Manifest, type Target } from './manifest.js';
import { diamondSize, flipOf, type IsoMeta } from './ops/iso.js';

/**
 * The camera of a target: its own `view`, else its kind's, else the
 * project's. A texture is flat, and a tileset has its own `view` field, so
 * both count as front-facing here.
 */
export function viewOf(config: ResolvedConfig, target: Target): View {
  if (isTileArt(target)) return 'front';
  if (target.compose === 'iso-wall') return 'isometric';
  return target.view ?? config.kinds[target.kind]?.view ?? config.view;
}

/** Width of one grid cell in board units. */
function cellUnits(config: ResolvedConfig): number {
  return config.iso.tile ?? config.kinds.tile?.width ?? 1;
}

/** Width of one grid cell in atlas px at `scale`. */
export function cellPx(config: ResolvedConfig, scale: number): number {
  return cellUnits(config) * config.atlas.unit * scale;
}

/** The width of a target's footprint in board units, when the footprint sets the size of its art. */
export function footprintUnits(config: ResolvedConfig, target: Target): number | undefined {
  if (!target.footprint || target.height !== undefined || target.width !== undefined) return undefined;
  return diamondSize(target.footprint, cellUnits(config)).width;
}

/** The height of the guide box (or of a room's walls) in cells. */
export function guideRise(config: ResolvedConfig, target: Target): number {
  const cell = cellUnits(config);
  if (target.rise !== undefined) return target.rise / cell;
  if (target.height === undefined || !target.footprint) return isRoom(target) ? 1.5 : 1;
  return Math.max(0.1, target.height / cell - diamondSize(target.footprint, 1).height);
}

/** The grid data of an asset, or undefined for front-facing art and for isometric art with none. */
export function isoOf(config: ResolvedConfig, target: Target, asset: string): IsoMeta | undefined {
  if (target.compose === 'iso-wall') return { wall: asset as 'left' | 'right', length: target.length };
  if (viewOf(config, target) !== 'isometric' || isDerived(target)) return undefined;
  const facing = target.compose === 'strip' && target.facings ? target.facings[target.frames.indexOf(asset)] : target.facing;
  if (!target.footprint && !facing) return undefined;
  const flip = facing && flipOf(facing, (target.compose === 'strip' && target.facings) || [facing]);
  return { ...(target.footprint ? { footprint: target.footprint } : {}), ...(facing ? { facing } : {}), ...(flip ? { flip } : {}) };
}

/**
 * The settings that the size, the pivot and the grid data of an isometric
 * final depend on. `final` runs again when they change, and `pack` stops.
 * Undefined for front-facing art, and for a target that takes them from its base.
 */
export function isoKey(config: ResolvedConfig, target: Target): string | undefined {
  if (viewOf(config, target) !== 'isometric' || isDerived(target)) return undefined;
  const { footprint, origin, facing, width, height } = target;
  const own = target.compose === 'iso-wall' ? { length: target.length, shade: target.shade } : target.compose === 'strip' ? { facings: target.facings } : {};
  return JSON.stringify({ cell: cellUnits(config), footprint, origin, facing, width, height, ...own });
}

/** Refuses fields that do not fit the view of a target. The view can come from the config, so the manifest alone cannot check this. */
export function checkViews(config: ResolvedConfig, manifest: Manifest): void {
  const byName = new Map(manifest.map((t) => [t.target, t]));
  for (const target of manifest) {
    const head = `Target "${target.target}"`;
    const isometric = viewOf(config, target) === 'isometric';
    const strip = target.compose === 'strip' ? target : undefined;
    const set = [
      ...(['footprint', 'origin', 'rise', 'facing'] as const).filter((field) => target[field] !== undefined),
      ...(strip?.facings ? ['facings' as const] : []),
    ];
    if (target.compose === 'texture' && target.view === 'isometric') throw new Error(`${head}: remove "view". A texture is flat.`);
    if (target.compose === 'iso-wall') {
      if (set.length) throw new Error(`${head}: an iso-wall does not take "${set[0]}"`);
      const owner = byName.get(splitRef(target.base)[0])!;
      if (viewOf(config, owner) !== 'front') throw new Error(`${head}: base "${target.base}" is isometric. Set "view": "front" on "${owner.target}": the wall is made from a front-facing panel.`);
      continue;
    }
    if (set.length && !isometric) throw new Error(`${head}: "${set[0]}" needs "view": "isometric"`);
    const takes = { footprint: ['single', 'sheet', 'backdrop'], origin: ['single', 'sheet', 'backdrop', 'strip'], rise: ['single', 'sheet', 'backdrop'], facing: ['single', 'strip'], facings: ['strip'] };
    for (const field of set) if (!takes[field].includes(target.compose)) throw new Error(`${head}: a ${target.compose} does not take "${field}"`);
    if (target.rise !== undefined && !target.footprint) throw new Error(`${head}: "rise" needs "footprint"`);
    if (target.compose === 'backdrop' && isometric && !target.footprint) throw new Error(`${head}: an isometric backdrop is a room, so it needs "footprint". For a flat picture or a wall panel, set "view": "front".`);
    if (strip?.facings) {
      if (strip.facing) throw new Error(`${head}: set "facing" or "facings", not both`);
      if (strip.facings.length !== strip.frames.length) throw new Error(`${head}: "facings" has ${strip.facings.length} entries for ${strip.frames.length} frames`);
    }
  }
}
