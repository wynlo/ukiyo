import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { assetNames, drawnFloor, splitRef, tileSources, type TextureTarget, type TilesetTarget } from '../manifest.js';
import { rawPath, readMeta, stagePath, targetDir, type FailedCheck, type TargetMeta } from '../meta.js';
import { readRaster, toSharp, writePng, type Raster } from '../ops/raster.js';
import { applyRepair, makeSeamless, repairInput, resizeWrapped, SEAM_LIMIT, STEP_LIMIT, REPAIR_LIMIT } from '../ops/texture.js';
import { applyFrontEdge, drawFaceTiles, drawFrontMap, faceAtFoot, faceNames, frontMapRegions } from '../ops/front.js';
import { alignEdges, applyEdge, BLOCK, cutTiles, drawMap, lockEdges, padMap, TILE_NAMES, tileName, toIso } from '../ops/tileset.js';
import { fileSha } from '../approved.js';
import type { Core } from './core.js';
import type { CutSteps } from './cut.js';

export type TileSteps = ReturnType<typeof createTileSteps>;

/** The px of one tile on the map the model edits. The map is 4 tiles wide. */
const EDIT_TILE = 256;
/** The repeat of the map around the picture the model edits, in tiles on each side. It is cropped from the edit. */
const EDIT_MARGIN = 0.5;
/** The mean difference of an edit outside the border band, 0 to 255 per channel, over which it is reported. */
const DRIFT_LIMIT = 30;

/** One hash over files, in order. A missing file counts as missing. */
export function filesSha(files: string[]): string {
  return createHash('sha256').update(files.map((file) => fileSha(file) ?? '-').join('\n')).digest('hex').slice(0, 16);
}

const rasterSha = (raster: Raster): string => createHash('sha256').update(raster.data).digest('hex').slice(0, 16);

/** `ukiyo final` of textures and tilesets, and the images their edits start from. */
export function createTileSteps(core: Core, cut: CutSteps) {
  const { config, emit, byName, backgroundFor, scaleFor } = core;

  const widthOf = (target: TextureTarget | TilesetTarget): number => Math.round((target.width ?? config.kinds[target.kind]?.width ?? 1) * config.atlas.unit * scaleFor(target));
  const frameFile = (target: string, id: string): string => path.join(targetDir(config, target), 'frames', `${id}.png`);

  /** The image a texture is made from: its own edit (`ukiyo edit`), else `raw.png`. `cut` copies it. */
  const textureSource = (target: TextureTarget): string => {
    const own = frameFile(target.target, target.target);
    return fs.existsSync(own) ? own : rawPath(config, target.target);
  };

  /** Whether `frames/repair.png` is an edit of this image. */
  const repairs = (target: TextureTarget, input: Raster): boolean => fs.existsSync(frameFile(target.target, 'repair')) && readMeta(config, target).repairOf === rasterSha(input);

  /**
   * Writes the image that shows the joins of a texture, for the repair edit.
   * `sha` identifies the image, and `drawn` is whether its repair exists.
   */
  const writeRepairInput = async (target: TextureTarget): Promise<{ file: string; sha: string; drawn: boolean }> => {
    const { raster } = await makeSeamless(await readRaster(textureSource(target)), target.flatten);
    const input = repairInput(raster);
    const file = path.join(targetDir(config, target.target), 'repair-input.png');
    await writePng(input, file);
    return { file, sha: rasterSha(input), drawn: repairs(target, input) };
  };

  /** The repeating texture at the px of its source, made from `cut/`. `repaired`: its joins come from the repair edit. */
  const seamless = async (target: TextureTarget): Promise<{ raster: Raster; seam: number; step: number; drift: number; repaired: boolean }> => {
    const { raster, seam, step } = await makeSeamless(await readRaster(stagePath(config, target.target, 'cut', target.target)), target.flatten);
    if (!target.repair || !repairs(target, repairInput(raster))) return { raster, seam, step, drift: 0, repaired: false };
    const repair = await applyRepair(raster, await readRaster(frameFile(target.target, 'repair')));
    return { raster: repair.raster, seam, step, drift: repair.drift, repaired: true };
  };

  const finalizeTexture = async (target: TextureTarget, meta: TargetMeta): Promise<number> => {
    const name = target.target;
    const { raster, seam, step, drift, repaired } = await seamless(target);
    const floor = drawnFloor(target) ?? 0;
    const width = widthOf(target);
    const size = Math.max(width, floor);
    if (size > width) emit({ type: 'warn', step: 'final', target: name, message: `drawn ${target.drawn} CSS px needs ${floor} px: export raised from ${width} to ${size} px.` });
    const output = stagePath(config, name, 'final', name);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    await writePng(await resizeWrapped(raster, size), output);
    const ratio = raster.width / size;
    meta.assets[name] = { ...meta.assets[name]!, width: size, height: size, anchor: { x: 0, y: 0 }, detail: ratio < 0.99 ? Math.round(ratio * 1000) / 1000 : 1, sourceScale: Math.round(ratio * 1000) / 1000, seam: Math.round(seam * 100) / 100, step: Math.round(step * 100) / 100 };
    meta.warnings = meta.warnings.filter((w) => !w.startsWith('texture '));
    const warn = (message: string) => {
      meta.warnings.push(`texture ${message}`);
      emit({ type: 'warn', step: 'final', target: name, message });
    };
    if (target.repair && !repaired) warn(`has no repair of its current image. Run \`ukiyo gen ${name}\`, \`ukiyo cut ${name}\` and \`ukiyo final ${name}\`.`);
    // Defects that a look at a small proof can miss. They stop approval and `pack`.
    const failed: FailedCheck[] = [];
    const fail = (check: string, message: string) => {
      failed.push({ name: check, output: message });
      warn(message);
    };
    if (!repaired && seam > SEAM_LIMIT) fail('texture-join', `the two ends do not match (join score ${seam.toFixed(1)}, limit ${SEAM_LIMIT}). ${target.repair ? '' : 'Set "repair": true, or generate it again. '}A material with bands or one large part does not repeat: use a backdrop for a wall panel.`);
    else if (!repaired && step > STEP_LIMIT) fail('texture-join', `the join cuts through shapes (step ${step.toFixed(1)}, limit ${STEP_LIMIT}). Generate it again${target.repair ? '' : ', or set "repair": true'}.`);
    if (repaired && drift > REPAIR_LIMIT) fail('texture-repair', `the repair moved the pattern, so a faded second copy shows at the joins (drift ${drift.toFixed(2)}, limit ${REPAIR_LIMIT}). Remove "repair" when the join is good without it, or run \`ukiyo gen --force ${name}\`.`);
    meta.checks = failed.length ? failed : undefined;
    return size;
  };

  // ---- tileset ---------------------------------------------------------------------

  const textureOf = (ref: string): TextureTarget => byName.get(splitRef(ref)[0]) as TextureTarget;

  /** Every final a tileset is made from. `fileOf` gives the file of an asset. */
  const sourceFiles = (target: TilesetTarget, fileOf = (name: string, asset: string): string => stagePath(config, name, 'final', asset)): string[] =>
    tileSources(target).flatMap((name) => assetNames(byName.get(name)!).filter((asset) => asset !== BLOCK).map((asset) => fileOf(name, asset)));

  const requireSources = (target: TilesetTarget): void => {
    for (const name of tileSources(target)) {
      const source = byName.get(name)!;
      const missing = assetNames(source).some((asset) => !fs.existsSync(stagePath(config, name, 'final', asset)));
      if (missing) throw new Error(`"${name}" has no final yet; run \`ukiyo final ${name}\` first`);
    }
  };

  /** The map of a tileset as the model gets it, with a margin and the textures at the px of the edit. Written to `raw.png`. */
  const writeEdgeInput = async (target: TilesetTarget): Promise<string> => {
    requireSources(target);
    const at = async (ref: string): Promise<Raster> => {
      const texture = textureOf(ref);
      const sharpest = fs.existsSync(stagePath(config, texture.target, 'cut', texture.target)) ? (await seamless(texture)).raster : await readRaster(stagePath(config, texture.target, 'final', texture.target));
      return resizeWrapped(sharpest, EDIT_TILE);
    };
    const upper = await at(target.upper!);
    const map = target.view === 'front' ? drawFrontMap({ upper, lower: await at(target.lower!), face: await at(target.face!) }, target.height, target.shape) : drawMap(upper, target.lower ? await at(target.lower) : null, target.shape);
    const file = rawPath(config, target.target);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    await toSharp(padMap(map, EDIT_TILE * EDIT_MARGIN)).flatten({ background: backgroundFor(target) }).png().toFile(file);
    return file;
  };

  /**
   * Crops the margin from an edit of `raw.png`, so `frames/edge.png` holds the
   * 4x4 map only. A `raw.png` from an older version has no margin.
   */
  const cropEdge = async (target: TilesetTarget, file: string): Promise<Buffer> => {
    const input = rawPath(config, target.target);
    const tilesWide = 4 + EDIT_MARGIN * 2;
    if (!fs.existsSync(input) || (await sharp(input).metadata()).width !== EDIT_TILE * tilesWide) return fs.readFileSync(file);
    const { width } = await sharp(file).metadata();
    // Whole px for the margin and for the map.
    const margin = Math.max(1, Math.floor((width * EDIT_MARGIN) / tilesWide));
    const map = (margin * 4) / EDIT_MARGIN;
    const size = map + margin * 2;
    const whole = await sharp(file).resize(size, size, { fit: 'fill' }).png().toBuffer();
    return sharp(whole).extract({ left: margin, top: margin, width: map, height: map }).png().toBuffer();
  };

  /** The edit of the map at the px of the finals. On a side view its background is removed. */
  const edgeEdit = async (target: TilesetTarget, size: number): Promise<Raster> => {
    const frame = frameFile(target.target, 'edge');
    if (!fs.existsSync(frame)) throw new Error(`frames/edge.png is missing; run \`ukiyo gen ${target.target}\``);
    let file = frame;
    if (target.view === 'side') {
      await cut.cutEdits(target, ['edge'], false);
      file = stagePath(config, target.target, 'cut', 'edge');
    }
    return readRaster(await toSharp(await readRaster(file)).resize(size, size, { fit: 'fill' }).png().toBuffer());
  };

  /**
   * Makes the tiles of a tileset from the finals of the textures, and the edit
   * when there is one. They are written to `dir`, one PNG for each asset.
   */
  const finalizeTileset = async (target: TilesetTarget, meta: TargetMeta, dir: string): Promise<string> => {
    requireSources(target);
    const read = (name: string, asset = name) => readRaster(stagePath(config, name, 'final', asset));
    const warnings: string[] = [];
    let tiles: { name: string; image: Raster }[];
    let detail = 1;
    if (target.view === 'isometric') {
      const source = await Promise.all(TILE_NAMES.map((name) => read(target.source!, name)));
      const width = Math.max(4, Math.round(widthOf(target) / 4) * 4);
      const depth = target.side ? Math.max(2, Math.round(target.depth * config.atlas.unit * scaleFor(target))) : 0;
      tiles = source.map((tile, mask) => ({ name: tileName(mask), image: toIso(tile, width, depth) }));
      if (target.side) tiles.push({ name: BLOCK, image: toIso(source[15]!, width, depth, await read(splitRef(target.side)[0])) });
      // A tile edge is width / √2 px long on the screen.
      detail = Math.min(1, source[0]!.width / (width / Math.SQRT2));
      if (detail < 0.95) warnings.push(`the source tiles fill ${Math.round(detail * 100)}% of the export size, so the tiles are soft.`);
    } else {
      const upper = await read(splitRef(target.upper!)[0]);
      const lower = target.lower ? await read(splitRef(target.lower)[0]) : null;
      const face = target.face ? await read(splitRef(target.face)[0]) : null;
      for (const ref of [target.upper, target.lower, target.face]) {
        if (ref && widthOf(textureOf(ref)) !== widthOf(target)) throw new Error(`${ref} is not one tile wide (${widthOf(textureOf(ref))} px, the tile has ${widthOf(target)} px). Give the texture and the tileset the same "width".`);
      }
      for (const [ref, other] of [[target.face, face], [target.lower, lower]] as const) {
        if (other && other.width !== upper.width) throw new Error(`${target.upper} is ${upper.width} px and ${ref} is ${other.width} px. Give both the same "width" and "drawn", then run \`ukiyo final --force\` on them.`);
      }
      let map = face ? drawFrontMap({ upper, lower: lower!, face }, target.height, target.shape) : drawMap(upper, lower, target.shape);
      detail = Math.min(1, ...[target.upper, target.lower, target.face].flatMap((ref) => (ref ? [readMeta(config, textureOf(ref)).assets[splitRef(ref)[0]]?.detail ?? 1] : [])));
      if (detail < 0.95) warnings.push(`the textures fill ${Math.round(detail * 100)}% of the export size, so the tiles are soft.`);
      if (target.edge) {
        // Under an inner corner of a tall face, a tile edge has the face where the others have the ground.
        const odd = face ? (mask: number) => faceAtFoot(mask, target.height) : undefined;
        const regions = face ? frontMapRegions(map.width / 4, target.height, target.shape) : undefined;
        const edit = alignEdges(await edgeEdit(target, map.width), odd);
        const { raster, drift } = regions ? applyFrontEdge(map, edit, regions, target.height) : applyEdge(map, edit, target.shape);
        map = lockEdges(raster, regions, odd);
        if (drift > DRIFT_LIMIT) warnings.push(`the edit changed the map away from its borders (difference ${Math.round(drift)}, limit ${DRIFT_LIMIT}). Check that the borders did not move.`);
        const drawn = Math.floor((await sharp(frameFile(target.target, 'edge')).metadata()).width / 4);
        const sharpness = drawn / upper.width;
        if (sharpness < 0.95) warnings.push(`the edit has ${drawn} px for each tile of ${upper.width} px, so the borders are soft.`);
        detail = Math.min(detail, sharpness);
        if (meta.drawnFrom && meta.drawnFrom !== filesSha(sourceFiles(target))) warnings.push(`the textures changed after the edge was drawn. Run \`ukiyo gen --force ${target.target}\` if the edge no longer fits.`);
      }
      tiles = cutTiles(map).map((image, mask) => ({ name: tileName(mask), image }));
      if (face) for (const [i, image] of drawFaceTiles(face, target.height, target.shape).entries()) tiles.push({ name: faceNames(target.height)[i]!, image });
    }
    fs.mkdirSync(dir, { recursive: true });
    for (const { name, image } of tiles) {
      await writePng(image, path.join(dir, `${name}.png`));
      meta.assets[name] = { ...meta.assets[name]!, width: image.width, height: image.height, anchor: { x: 0, y: 0 }, detail: detail < 0.99 ? Math.round(detail * 1000) / 1000 : 1 };
    }
    meta.warnings = [...meta.warnings.filter((w) => !w.startsWith('tileset ')), ...warnings.map((w) => `tileset ${w}`)];
    for (const message of warnings) emit({ type: 'warn', step: 'final', target: target.target, message });
    const { width, height } = tiles[0]!.image;
    return `${tiles.length} tiles, ${width}x${height} px`;
  };

  return { textureSource, writeRepairInput, finalizeTexture, sourceFiles, writeEdgeInput, cropEdge, finalizeTileset };
}
