import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { assetNames, drawnFloor, frameName, isTileArt, splitRef, type IsoWallTarget, type PuppetTarget, type SplitTarget, type Target, type TextureTarget, type TilesetTarget } from '../manifest.js';
import { blockingGate, readMeta, stagePath, targetDir, type AssetMeta } from '../meta.js';
import { packAtlas, resampleInputs, shippedFrames, shipScaleOf, type AtlasClip, type AtlasEmitter, type PackInput } from '../ops/pack.js';
import { declaredAspect, matchesAspect, pngSize } from '../ops/aspect.js';
import { contactSheet, type SheetEntry } from '../ops/sheet.js';
import { approvedOf, approvedPath, fileSha, protectApproved } from '../approved.js';
import { sizeReport } from '../size.js';
import { cellPx } from '../view.js';
import type { Core } from './core.js';
import type { LightsSteps } from './lights.js';
import { readRaster, writePng, type Raster } from '../ops/raster.js';
import { resizeWrapped } from '../ops/texture.js';
import { causticsTexture, noiseTexture, surfaceFrames } from '../ops/surface.js';
import { emissiveMap, groundShadow, normalMap } from '../ops/maps.js';
import { emitterOf } from '../ops/particles.js';
import { viewOf } from '../view.js';
import { BLOCK, shrink, shrinkIso } from '../ops/tileset.js';
import { averageColor, writeTexture, writeTileset, type SheetResult } from '../ops/tilesheet.js';
import { filesSha, type TileSteps } from './tiles.js';

export type PackSteps = ReturnType<typeof createPackSteps>;

/** `ukiyo sheet` and `ukiyo pack`. */
export function createPackSteps(core: Core, lights: LightsSteps, tiles: TileSteps) {
  const { config, emit, manifest, pick, byName, groupOf, settle, anchorFor, gridKey } = core;
  const { frameLights, dressLights, lightRules } = lights;

  // ---- sheet -----------------------------------------------------------------------

  const sheet = async (names?: string[]) => {
    const written: string[] = [];
    for (const target of pick(names)) {
      const outputs = assetNames(target);
      const stage = outputs.every((n) => fs.existsSync(stagePath(config, target.target, 'final', n))) ? 'final' : 'cut';
      const found = outputs.map((name) => ({ name, file: stagePath(config, target.target, stage, name) })).filter((f) => fs.existsSync(f.file));
      if (found.length === 0) {
        emit({ type: 'skip', step: 'sheet', target: target.target, message: 'nothing cut yet' });
        continue;
      }
      const entries: SheetEntry[] = [];
      for (const { name, file } of found) {
        const m = await sharp(file).metadata();
        entries.push({ name, file, width: m.width ?? 0, height: m.height ?? 0 });
      }
      const file = path.join(targetDir(config, target.target), 'sheet.png');
      await contactSheet(entries, file, config.styleGuide.canvas.backgroundColor);
      written.push(file);
      emit({ type: 'done', step: 'sheet', target: target.target, message: `sheet.png (${stage})` });
    }
    return written;
  };

  // ---- pack ------------------------------------------------------------------------

  const otherAtlasFrames = (group: string) => {
    const names = new Set<string>();
    if (!fs.existsSync(config.atlasDir)) return names;
    for (const file of fs.readdirSync(config.atlasDir)) {
      if (file.endsWith('.json') && file !== `${group}.json`) for (const name of shippedFrames(path.join(config.atlasDir, file))) names.add(name);
    }
    return names;
  };

  type ShipSource = { file: string; from: 'final' | 'approved'; fields: Omit<AssetMeta, 'name' | 'status'>; builtOn?: string };

  /**
   * The file an asset ships from: its final when it is approved (or pending
   * with --allow-pending), else the last approved art in the approved slot.
   * Rejected art never ships. `held` says why nothing can ship.
   */
  const shipSource = (target: Target, meta: ReturnType<typeof readMeta>, name: string, allowPending: boolean): ShipSource | { held: string } => {
    const asset = meta.assets[name]!;
    const file = stagePath(config, target.target, 'final', name);
    const exists = fs.existsSync(file);
    const gate = blockingGate(meta);
    if (exists && !gate && (asset.status === 'approved' || (allowPending && asset.status === 'pending'))) return { file, from: 'final', fields: asset, builtOn: asset.builtOn };
    const record = approvedOf(config, target.target, asset);
    // The approved slot ships unless the current final is that same art: then its own review and gate decide.
    if (record && (!exists || fileSha(file) !== record.sha256)) return { file: approvedPath(config, target.target, 'final', name), from: 'approved', fields: record, builtOn: record.builtOn };
    return { held: !exists ? 'no final' : gate ? `gate ${gate.name} failed` : `${asset.status}, no approved art` };
  };

  /** Why a split frame must not ship with the base frame that ships, or null when they match. */
  const splitMismatch = (target: SplitTarget, meta: ReturnType<typeof readMeta>, source: ShipSource, allowPending: boolean, shaCache: Map<string, string | null>): string | null => {
    const [baseName, baseAsset] = splitRef(target.base);
    const baseTarget = byName.get(baseName);
    if (!baseTarget) return null;
    const base = shipSource(baseTarget, readMeta(config, baseTarget), baseAsset, allowPending);
    if ('held' in base) return null;
    if (!shaCache.has(base.file)) shaCache.set(base.file, fileSha(base.file));
    const baseSha = shaCache.get(base.file);
    // The masks, lights and plate were made for another base than the one that ships.
    if (meta.stale && meta.stale.sha256 === baseSha && source.from === 'final') return `${meta.stale.base} changed after its ${meta.stale.redo.join(', ')} were made`;
    if (source.builtOn) return source.builtOn === baseSha ? null : `cut from another ${target.base} than the one that ships`;
    // No hash recorded (older outputs): the base size must still match.
    const part = source.fields.part;
    const size = pngSize(base.file);
    if (part && size && (part.baseWidth !== size.width || part.baseHeight !== size.height)) return `cut from a ${part.baseWidth}x${part.baseHeight} ${target.base}, but it ships at ${size.width}x${size.height}`;
    return null;
  };

  /** Why a puppet frame must not ship with the base and the body that ship, or null when they match. */
  const puppetMismatch = (target: PuppetTarget, meta: ReturnType<typeof readMeta>, name: string, source: ShipSource, allowPending: boolean): string | null => {
    const [baseName, baseAsset] = splitRef(target.base);
    const baseTarget = byName.get(baseName)!;
    const base = shipSource(baseTarget, readMeta(config, baseTarget), baseAsset, allowPending);
    if (source.builtOn && !('held' in base) && fileSha(base.file) !== source.builtOn) return `made from another ${target.base} than the one that ships`;
    if (name === 'body' || !source.fields.builtBody) return null;
    const body = shipSource(target, meta, 'body', allowPending);
    return !('held' in body) && fileSha(body.file) !== source.fields.builtBody ? 'placed on another body than the one that ships' : null;
  };

  /** Why a wall must not ship with the panel that ships, or null when it was made from it. */
  const wallMismatch = (target: IsoWallTarget, source: ShipSource, allowPending: boolean): string | null => {
    const [baseName, baseAsset] = splitRef(target.base);
    const owner = byName.get(baseName)!;
    const base = isTileArt(owner) ? tileFiles(owner, readMeta(config, owner), allowPending) : shipSource(owner, readMeta(config, owner), baseAsset, allowPending);
    if ('held' in base) return `${target.base} cannot ship (${base.held})`;
    return source.builtOn === fileSha('file' in base ? base.file : base.fileOf(baseAsset)) ? null : `made from another ${target.base} than the one that ships`;
  };

  /** The master file a frame ships from (`shipSource`), by frame name: `target` or `target/asset`. Null when it does not ship. */
  const masterFile = (frame: string, allowPending: boolean): string | null => {
    const [name, asset] = frame.includes('/') ? frame.split('/', 2) : [frame, undefined];
    const target = manifest.find((t) => t.target === name);
    if (!target) return null;
    const meta = readMeta(config, target);
    const assetName = asset ?? assetNames(target)[0];
    if (!assetName || !meta.assets[assetName]) return null;
    const source = shipSource(target, meta, assetName, allowPending);
    return 'held' in source ? null : source.file;
  };

  // ---- textures and tilesets ---------------------------------------------------------

  type TileFiles = { from: 'final' | 'approved'; fileOf: (name: string) => string; fields: (name: string) => Omit<AssetMeta, 'name' | 'status'>; scale?: number };

  /**
   * The files a texture or a tileset ships from: all finals, or all approved
   * art. Never some of each: tiles of two versions do not fit each other.
   */
  const tileFiles = (target: TextureTarget | TilesetTarget, meta: ReturnType<typeof readMeta>, allowPending: boolean): TileFiles | { held: string } => {
    const names = assetNames(target);
    const gate = blockingGate(meta);
    const final = (name: string) => stagePath(config, target.target, 'final', name);
    const missing = names.some((name) => !fs.existsSync(final(name)));
    const statuses = names.map((name) => meta.assets[name]!.status);
    const status = statuses.find((s) => s === 'rejected') ?? statuses.find((s) => s === 'pending') ?? 'approved';
    if (!missing && !gate && (status === 'approved' || (allowPending && status === 'pending'))) return { from: 'final', fileOf: final, fields: (name) => meta.assets[name]!, scale: meta.finalScale };
    const records = names.map((name) => approvedOf(config, target.target, meta.assets[name]));
    // Tiles that were approved together were made from the same sources.
    if (records.every((record) => record && record.builtOn === records[0]!.builtOn)) return { from: 'approved', fileOf: (name) => approvedPath(config, target.target, 'final', name), fields: (name) => meta.assets[name]!.approved!, scale: records[0]!.scale };
    return { held: missing ? 'no final' : gate ? `gate ${gate.name} failed` : `${status}, no approved art` };
  };

  /** Why a tileset must not ship with the textures that ship, or null when it was made from them. */
  const tilesetMismatch = (target: TilesetTarget, source: TileFiles, allowPending: boolean): string | null => {
    const held: string[] = [];
    const files = tiles.sourceFiles(target, (name, asset) => {
      const owner = byName.get(name) as TextureTarget | TilesetTarget;
      const from = tileFiles(owner, readMeta(config, owner), allowPending);
      if (!('held' in from)) return from.fileOf(asset);
      if (!held.some((line) => line.startsWith(`${name} `))) held.push(`${name} cannot ship (${from.held})`);
      return '';
    });
    if (held.length) return held.join(', ');
    return source.fields(assetNames(target)[0]!).builtOn === filesSha(files) ? null : 'it was made from other textures than the ones that ship';
  };

  /** Writes one texture or tileset to its own files. */
  const packTiles = async (target: TextureTarget | TilesetTarget, allowPending: boolean, allowDrop: boolean): Promise<{ result?: SheetResult; held?: string }> => {
    const name = target.target;
    protectApproved(config, target);
    settle(target, 'pack');
    const meta = readMeta(config, target);
    const fail = (message: string): { held: string } => {
      emit({ type: 'error', step: 'pack', target: name, message: `${message} The files were not written.` });
      return { held: 'failed' };
    };
    const source = tileFiles(target, meta, allowPending);
    const shippedNow = [...shippedFrames(path.join(config.atlasDir, `${name}.json`))];
    if ('held' in source) {
      const ships = shippedNow.length > 0;
      emit({ type: ships ? 'warn' : 'skip', step: 'pack', target: name, message: `${source.held}${ships ? '; the files in the atlas folder stay as they are' : ''}` });
      return { held: source.held };
    }
    const frames = new Set(assetNames(target).map((asset) => frameName(target, asset)));
    const lost = shippedNow.filter((frame) => !frames.has(frame));
    if (lost.length > 0 && !allowDrop) return fail(`the current files ship ${lost.length} frame${lost.length === 1 ? '' : 's'} that the target no longer has: ${lost.slice(0, 8).join(', ')}${lost.length > 8 ? ', ...' : ''}. Pass --allow-drop to remove them.`);
    const group = groupOf(target);
    const { groupScale, shipScale } = shipScaleOf(config.atlas, group);
    if (source.scale !== undefined && Math.abs(source.scale - groupScale) / groupScale > 0.15) return fail(`packs at ${groupScale}x, but it was exported at ${source.scale.toFixed(2)}x. Run \`ukiyo final --force ${name}\` and approve it again.`);
    const factor = shipScale / groupScale;
    /** Tile px at the ship scale. A fraction of a px would open a gap between tiles. */
    const ship = (px: number, what: string): number => {
      const shipped = Math.round(px * factor * 1000) / 1000;
      if (!Number.isInteger(shipped)) throw new Error(`the ${what} of ${px} px is ${shipped} px at the ship scale. Choose a size or an "atlas.shipScale" that gives a whole number.`);
      return shipped;
    };
    try {
      let result: SheetResult;
      if (target.compose === 'texture') {
        const image = await readRaster(source.fileOf(name));
        const fields = source.fields(name);
        const floor = drawnFloor(target);
        const have = Math.round(image.width * (fields.detail ?? 1));
        if (floor !== undefined && have < floor) return fail(`${name} has ${have} px, needs ${floor} px (drawn ${target.drawn} CSS px x 3). Run \`ukiyo size ${name}\`.`);
        const size = ship(image.width, 'width');
        const tile = await resizeWrapped(image, size);
        // The frames are made from the tile that ships, so they have its px.
        const animation = target.animate ? { frames: surfaceFrames(tile, target.animate), durationMs: Math.round(target.animate.periodMs / target.animate.frames) } : undefined;
        result = await writeTexture({ name, group, scale: shipScale, image: tile, detail: fields.detail, ...(animation ? { animation, noise: noiseTexture(target.animate!.cells) } : {}), ...(target.animate?.caustics ? { caustics: causticsTexture(Math.min(512, size), target.animate.cells) } : {}) }, config.atlasDir);
      } else {
        const why = tilesetMismatch(target, source, allowPending);
        if (why) return fail(`${name} does not match its textures: ${why}. Approve the textures, run \`ukiyo final ${name}\`, then review it.`);
        const images = await Promise.all(assetNames(target).map(async (asset) => ({ name: asset, image: await readRaster(source.fileOf(asset)) })));
        const first = images[0]!.image;
        const width = ship(first.width, 'tile width');
        const height = ship(first.height, 'tile height');
        const iso = target.view === 'isometric';
        const depth = iso ? height - width / 2 : 0;
        const shipped = (asset: string, image: Raster): Raster => (factor === 1 ? image : iso ? shrinkIso(image, width, depth, asset === BLOCK) : shrink(image, width, height));
        // An isometric tileset has the materials of the tileset it is made from.
        const from = (iso ? byName.get(target.source!) : target) as TilesetTarget;
        const material = (ref: string, mask: number) => ({ name: splitRef(ref)[0], color: averageColor(images[mask]!.image) });
        result = await writeTileset({ name, group, scale: shipScale, view: target.view, tiles: images.map(({ name: asset, image }) => ({ name: asset, image: shipped(asset, image) })), depth, ...(target.view === 'front' ? { height: target.height } : {}), upper: material(from.upper!, 15), ...(from.lower ? { lower: material(from.lower, 0) } : {}) }, config.atlasDir);
      }
      if (source.from === 'approved') emit({ type: 'warn', step: 'pack', target: name, message: 'shipped the last approved art' });
      emit({ type: 'done', step: 'pack', target: name, message: `${target.compose}, ${result.width}x${result.height}` });
      return { result };
    } catch (error) {
      return fail(error instanceof Error ? error.message : String(error));
    }
  };

  /**
   * The inputs with the maps their targets ask for (`maps`), made from the
   * images that ship. The map PNGs are written to `dir`.
   */
  const withMaps = async (inputs: PackInput[], owners: Map<string, Target>, dir: string): Promise<PackInput[]> => {
    const out: PackInput[] = [];
    for (const [i, input] of inputs.entries()) {
      const target = owners.get(input.name);
      // A piece, a limb or an overlay is drawn on its base, so it has the maps of the base. Its shadow is the shadow of the base.
      const base = target?.compose === 'split' || target?.compose === 'puppet' || target?.compose === 'layer' ? manifest.find((other) => other.target === splitRef(target.base)[0]) : undefined;
      const wanted = target?.maps ?? base?.maps?.filter((map) => map !== 'shadow');
      if (!target || !wanted?.length) {
        out.push(input);
        continue;
      }
      const sprite = await readRaster(input.file);
      const maps: NonNullable<PackInput['maps']> = {};
      if (wanted.includes('normal')) await writePng(normalMap(sprite), (maps.normal = path.join(dir, `${i}-n.png`)));
      // Every pixel of an effect that is drawn as light gives light.
      if (wanted.includes('emissive')) await writePng(emissiveMap(sprite, lightRules(), target.compose === 'effect' && target.blend === 'add'), (maps.emissive = path.join(dir, `${i}-e.png`)));
      const shadow = wanted.includes('shadow') ? groundShadow(sprite, viewOf(config, target) === 'isometric' ? 0.5 : 0.3) : undefined;
      out.push({ ...input, ...(Object.keys(maps).length ? { maps } : {}), ...(shadow ? { shadow } : {}) });
    }
    return out;
  };

  /** The emitters of the targets whose art is particles (`particles`), with the frames that ship. */
  const emittersOf = (targets: Target[], shipped: Set<string>): Record<string, AtlasEmitter> => {
    const emitters: Record<string, AtlasEmitter> = {};
    for (const target of targets) {
      if (!target.particles) continue;
      const frames = assetNames(target).map((name) => frameName(target, name)).filter((frame) => shipped.has(frame));
      if (frames.length === 0) continue;
      const clip = (target.compose === 'strip' || target.compose === 'effect') && frames.length === assetNames(target).length;
      // Particles of an effect that is drawn as light are drawn as light too.
      const blend = target.particles.blend ?? (target.compose === 'effect' ? target.blend : undefined);
      emitters[target.target] = { ...emitterOf({ ...target.particles, ...(blend ? { blend } : {}) }), ...(clip ? { clip: target.target } : { frames }) };
    }
    return emitters;
  };

  /** Strips play at this rate when they set no `fps`. */
  const STRIP_FPS = 6;

  /** The clips of the strips and effects whose frames all ship. */
  const clipsOf = (targets: Target[], shipped: Set<string>): Record<string, AtlasClip> => {
    const clips: Record<string, AtlasClip> = {};
    for (const target of targets) {
      if (target.compose !== 'strip' && target.compose !== 'effect') continue;
      const all = assetNames(target).map((name) => frameName(target, name));
      // Some frames can be held, for example new frames that are not approved yet. The clip has the frames that ship.
      const frames = all.filter((frame) => shipped.has(frame));
      if (frames.length < 2) continue;
      // The frames of an effect follow each other, so they make a clip only when none is missing between them.
      if (target.compose === 'effect' && frames.some((frame, i) => frame !== all[i])) continue;
      clips[target.target] = target.compose === 'effect' ? { frames, fps: target.fps, loop: target.loop, blend: target.blend } : { frames, fps: target.fps ?? STRIP_FPS, loop: target.loop ?? true };
    }
    return clips;
  };

  const pack = async (groups?: string[], allowPending = false, allowPendingPlans = false, allowDrop = false) => {
    const grouped = new Map<string, Target[]>();
    for (const target of manifest) {
      const group = groupOf(target);
      if (groups && groups.length > 0 && !groups.includes(group)) continue;
      grouped.set(group, [...(grouped.get(group) ?? []), target]);
    }
    const results: { group: string; png: string; frames: number; skipped: string[] }[] = [];
    const allGroups = new Set(manifest.map((target) => groupOf(target)));
    // Only textures and tilesets have files named after the target.
    const names = new Set(manifest.filter((target) => isTileArt(target)).map((target) => target.target));
    for (const [group, members] of grouped) {
      // `pack` writes and removes these files next to the atlas, so no other output may have their names.
      const taken = [`${group}_n`, `${group}_e`].filter((name) => allGroups.has(name) || names.has(name));
      const sides = members.flatMap((target) => (target.compose === 'texture' ? ['anim', 'noise', 'caustics'].map((side) => `${target.target}-${side}`) : [])).filter((name) => names.has(name) || allGroups.has(name));
      if (taken.length || sides.length) {
        emit({ type: 'error', step: 'pack', target: group, message: `${[...taken, ...sides].join(', ')}: this name is a file that \`pack\` writes for ${taken.length ? `group "${group}"` : 'a texture'}. Rename the group or target.` });
        continue;
      }
      for (const target of members) {
        if (!isTileArt(target)) continue;
        emit({ type: 'start', step: 'pack', target: target.target });
        const { result } = await packTiles(target, allowPending, allowDrop);
        if (result) results.push({ group: target.target, png: result.png, frames: result.frames.length, skipped: [] });
      }
      const targets = members.filter((target) => !isTileArt(target));
      if (targets.length === 0) continue;
      emit({ type: 'start', step: 'pack', target: group });
      const inputs: PackInput[] = [];
      const skipped: string[] = [];
      const { groupScale, shipScale } = shipScaleOf(config.atlas, group);
      const stale: string[] = [];
      // Frames under their target's `drawn` x 3: the group does not pack.
      const small: string[] = [];
      // The frames the current atlas ships. A repack keeps each of them while its final exists, whatever its review status or gate, so a pack never removes art a game already draws.
      const shipped = shippedFrames(path.join(config.atlasDir, `${group}.json`));
      // A frame that ships in any atlas keeps packing, also after its target moves to this group.
      const shippedAnywhere = new Set([...shipped, ...otherAtlasFrames(group)]);
      const kept: string[] = [];
      // Frames the atlas ships that cannot ship now, with the reason.
      const held = new Map<string, string>();
      const staleSplits: string[] = [];
      const stalePuppets: string[] = [];
      const staleWalls: string[] = [];
      const oldGrid: string[] = [];
      const oldScale: string[] = [];
      /** The target of each frame, for its maps. */
      const owners = new Map<string, Target>();
      const shaCache = new Map<string, string | null>();
      for (const target of targets) {
        // Approved art is copied to its slot, and a rejected candidate gives way to it, before anything is chosen.
        protectApproved(config, target);
        settle(target, 'pack');
        const meta = readMeta(config, target);
        // Finals exported at another scale would ship under a false scale label: soft art marked sharp.
        const made = meta.finalScale;
        if (made !== undefined && Math.abs(made - groupScale) / groupScale > 0.15 && assetNames(target).some((n) => fs.existsSync(stagePath(config, target.target, 'final', n)))) {
          stale.push(`${target.target} (${made.toFixed(2)}x)`);
          continue;
        }
        // A target whose last post-final gate failed never packs, not even with --allow-pending.
        const failedGate = blockingGate(meta);
        const shipsHere = (name: string) => shippedAnywhere.has(frameName(target, name));
        const hasApproved = assetNames(target).some((n) => approvedOf(config, target.target, meta.assets[n]));
        if (failedGate && !assetNames(target).some(shipsHere) && !hasApproved) {
          skipped.push(`${target.target} (gate ${failedGate.name} failed)`);
          continue;
        }
        // A split's part plan is reviewed as a whole: rejected never packs, pending packs only with --allow-pending.
        // An auto plan nobody has looked at never ships, not even in a preview pack, unless asked for.
        const unseenAuto = target.compose === 'split' && target.plan?.source === 'auto' && meta.plan?.status !== 'approved' && !allowPendingPlans;
        if (target.compose === 'split' && (unseenAuto || meta.plan?.status === 'rejected' || (!allowPending && meta.plan?.status !== 'approved')) && !assetNames(target).some(shipsHere)) {
          skipped.push(`${target.target} (plan ${meta.plan?.status ?? 'pending'})`);
          continue;
        }
        // `drawn` is checked on every frame, but on a parts target only on the reference part: the other parts share its scale.
        const floor = drawnFloor(target);
        let drawnRef: string | undefined;
        if (floor !== undefined && target.compose === 'parts') {
          drawnRef = target.uniformFrom && assetNames(target).includes(target.uniformFrom) ? target.uniformFrom : undefined;
          if (!drawnRef) {
            let best = -1;
            for (const name of assetNames(target)) {
              const file = stagePath(config, target.target, 'final', name);
              if (!fs.existsSync(file)) continue;
              const m = await sharp(file).metadata();
              const longest = Math.max(m.width ?? 0, m.height ?? 0);
              if (longest > best) [best, drawnRef] = [longest, name];
            }
          }
        }
        for (const name of assetNames(target)) {
          const frame = frameName(target, name);
          if (meta.assets[name]?.missing) continue;
          const source = shipSource(target, meta, name, allowPending);
          if ('held' in source) {
            if (shippedAnywhere.has(frame)) held.set(frame, source.held);
            skipped.push(`${frame} (${source.held})`);
            continue;
          }
          // The approved slot keeps the px size of its export. `finalScale` is the scale of the candidate.
          const record = approvedOf(config, target.target, meta.assets[name]);
          const exported = record?.scale !== undefined && (source.from === 'approved' || fileSha(source.file) === record.sha256) ? record.scale : undefined;
          if (exported !== undefined && Math.abs(exported - groupScale) / groupScale > 0.15) {
            oldScale.push(`${frame} (${exported.toFixed(2)}x)`);
            continue;
          }
          if (source.fields.isoKey !== gridKey(target, name)) {
            oldGrid.push(frame);
            continue;
          }
          if (target.compose === 'split') {
            const why = splitMismatch(target, meta, source, allowPending, shaCache);
            if (why) {
              staleSplits.push(`${frame}: ${why}`);
              held.set(frame, `stale split: ${why}`);
              skipped.push(`${frame} (stale)`);
              continue;
            }
          }
          if (target.compose === 'puppet') {
            const why = puppetMismatch(target, meta, name, source, allowPending);
            if (why) {
              stalePuppets.push(`${frame} is ${why}`);
              held.set(frame, `stale puppet: ${why}`);
              skipped.push(`${frame} (stale)`);
              continue;
            }
          }
          if (target.compose === 'iso-wall') {
            const why = wallMismatch(target, source, allowPending);
            if (why) {
              staleWalls.push(`${frame}: ${why}`);
              held.set(frame, `stale wall: ${why}`);
              skipped.push(`${frame} (stale)`);
              continue;
            }
          }
          if (source.from === 'approved') kept.push(`${frame} (current art ${meta.assets[name]!.status})`);
          const file = source.file;
          const asset: AssetMeta = source.from === 'final' ? meta.assets[name]! : { name, status: 'approved', ...source.fields };
          const m = await sharp(file).metadata();
          const declared = declaredAspect(config, target);
          if (declared && !matchesAspect(m.width ?? 0, m.height ?? 0, declared.ratio)) {
            emit({ type: 'warn', step: 'pack', target: group, message: `${frame} is ${m.width}x${m.height}, not ${declared.label}; run \`ukiyo final ${target.target}\`` });
          }
          if (floor !== undefined && (target.compose !== 'parts' || name === drawnRef)) {
            // An enlarged frame counts only the px its source fills.
            const detail = asset.detail !== undefined && asset.detail < 1 ? asset.detail : 1;
            const have = Math.round(Math.max(m.width ?? 0, m.height ?? 0) * detail);
            if (have < floor) {
              const room = asset.sourceScale !== undefined ? Math.floor(Math.max(m.width ?? 0, m.height ?? 0) * asset.sourceScale) : undefined;
              const report = detail < 1 || (room !== undefined && room < floor) ? sizeReport(config, target) : null;
              const fix =
                detail < 1 || (room !== undefined && room < floor)
                  ? `The source is too small, so final cannot fix it. ${report && !report.ok ? report.fix : `Generate ${target.target} again: run \`ukiyo size ${target.target}\`.`}`
                  : `Run \`ukiyo final --force ${target.target}\`.`;
              small.push(`${frame} has ${have} px, needs ${floor} px (drawn ${target.drawn} CSS px x 3). ${fix}`);
              continue;
            }
          }
          const content = asset.content && asset.content.x + asset.content.width <= (m.width ?? 0) && asset.content.y + asset.content.height <= (m.height ?? 0) ? asset.content : undefined;
          const lights = dressLights(target, name, source.from === 'approved' && (target.compose === 'split' || target.lights?.[name]?.locked) ? source.fields.lights : frameLights(target, name, meta) ?? (source.from === 'approved' ? source.fields.lights : undefined));
          // The wind class ships when its review is approved for the art that ships.
          const blown = meta.assets[name]?.effects;
          const wind = blown && blown.status === 'approved' && blown.wind !== 'none' && blown.hash === createHash('sha1').update(fs.readFileSync(file)).digest('hex').slice(0, 12) ? blown.wind : undefined;
          owners.set(frame, target);
          inputs.push({ name: frame, file, width: m.width ?? 0, height: m.height ?? 0, anchor: asset.anchor ?? anchorFor(target), tint: asset.tint, content, part: asset.part, ...(asset.iso ? { iso: asset.iso } : {}), ...(lights?.length ? { lights } : {}), ...(asset.water?.length ? { water: asset.water } : {}), ...(wind ? { wind } : {}), ...(asset.detail !== undefined && asset.detail < 1 ? { detail: asset.detail } : {}), ...(asset.sourceScale !== undefined ? { source: Math.floor(Math.max(m.width ?? 0, m.height ?? 0) * asset.sourceScale) } : {}) });
        }
      }
      if (stale.length > 0) {
        emit({ type: 'error', step: 'pack', target: group, message: `packs at ${groupScale}x, but these finals were exported at another scale: ${stale.join(', ')}. Run \`ukiyo final --force\` on them first. The atlas was not written.` });
        continue;
      }
      if (oldScale.length > 0) {
        emit({ type: 'error', step: 'pack', target: group, message: `packs at ${groupScale}x, but this approved art was exported at another scale: ${oldScale.join(', ')}. Run \`ukiyo final --force\` on it, then approve the new finals that are pending. The atlas was not written.` });
        continue;
      }
      if (oldGrid.length > 0) {
        emit({ type: 'error', step: 'pack', target: group, message: `the isometric settings of this art changed after its finals were made: ${oldGrid.join(', ')}. Run \`ukiyo final\` on it, then approve the new finals that are pending. The atlas was not written.` });
        continue;
      }
      if (small.length > 0) {
        for (const line of small) emit({ type: 'error', step: 'pack', target: group, message: line });
        emit({ type: 'error', step: 'pack', target: group, message: `${small.length} frame${small.length === 1 ? ' is' : 's are'} under the drawn size. The atlas was not written.` });
        continue;
      }
      if (staleSplits.length > 0 && !allowDrop) {
        // One error: the progress view shows only the last message of a group.
        emit({ type: 'error', step: 'pack', target: group, message: `${staleSplits.length} split frame${staleSplits.length === 1 ? ' does' : 's do'} not match the base that ships: ${staleSplits.map((line) => `stale split ${line}`).join('; ')}. Redo the masks and lights (\`ukiyo plan --relabel <base target>\`), the plate (\`ukiyo gen --force <split>\`), then \`ukiyo final\` and review the plan. The atlas was not written.` });
        continue;
      }
      if (stalePuppets.length > 0 && !allowDrop) {
        emit({ type: 'error', step: 'pack', target: group, message: `${stalePuppets.length} puppet frame${stalePuppets.length === 1 ? ' does' : 's do'} not match the art that ships: ${stalePuppets.join('; ')}. If the base changed, run \`ukiyo gen --force <puppet>\`, \`ukiyo cut <puppet>\` and \`ukiyo final <puppet>\`. Then review every output of the puppet. The atlas was not written.` });
        continue;
      }
      if (staleWalls.length > 0 && !allowDrop) {
        emit({ type: 'error', step: 'pack', target: group, message: `${staleWalls.length} wall frame${staleWalls.length === 1 ? ' does' : 's do'} not match the panel that ships: ${staleWalls.join('; ')}. Approve the panel, run \`ukiyo final\` on the walls, then review them. The atlas was not written.` });
        continue;
      }
      // A frame that moved to another group's atlas is not lost.
      const elsewhere = otherAtlasFrames(group);
      const lost = [...shipped].filter((name) => !inputs.some((input) => input.name === name) && !elsewhere.has(name));
      if (lost.length > 0 && !allowDrop) {
        const named = lost.map((name) => `${name} (${held.get(name) ?? 'no final'})`);
        emit({ type: 'error', step: 'pack', target: group, message: `the current atlas ships ${lost.length} frame${lost.length === 1 ? '' : 's'} that cannot ship now: ${named.slice(0, 8).join(', ')}${named.length > 8 ? ', ...' : ''}. Approve them or restore their approved finals, or pass --allow-drop to remove them. The atlas was not written.` });
        continue;
      }
      for (const k of kept) emit({ type: 'warn', step: 'pack', target: group, message: `shipped the last approved art of ${k}` });
      if (inputs.length === 0) {
        emit({ type: 'skip', step: 'pack', target: group, message: `nothing approved${skipped.length ? `; skipped ${skipped.length}` : ''}` });
        continue;
      }
      try {
        if (config.atlas.format === 'folder') {
          const dir = path.join(config.atlasDir, group);
          fs.mkdirSync(dir, { recursive: true });
          for (const input of inputs) {
            const out = path.join(dir, `${input.name.replace('/', '__')}.png`);
            fs.copyFileSync(input.file, out);
          }
          const lost = [members.some((t) => t.maps?.some((map) => map !== 'shadow')) ? 'maps' : '', Object.keys(clipsOf(members, new Set(inputs.map((input) => input.name)))).length ? 'clips' : '', members.some((t) => t.particles) ? 'emitters' : ''].filter(Boolean);
          if (lost.length) emit({ type: 'warn', step: 'pack', target: group, message: `atlas.format "folder" writes images only: ${lost.join(', ')} of this group are not written. Use the atlas format for them.` });
          for (const side of ['_n', '_e']) fs.rmSync(path.join(config.atlasDir, `${group}${side}.png`), { force: true });
          results.push({ group, png: dir, frames: inputs.length, skipped });
          emit({ type: 'done', step: 'pack', target: group, message: `${inputs.length} files in ${path.relative(config.root, dir)}${skipped.length ? `; skipped ${skipped.length}` : ''}` });
        } else {
          // `atlas.shipScale`: a group at the master scale ships resampled to it. The finals stay at the master scale.
          const tmp = shipScale !== groupScale ? fs.mkdtempSync(path.join(os.tmpdir(), `ukiyo-ship-${group}-`)) : null;
          const mapDir = fs.mkdtempSync(path.join(os.tmpdir(), `ukiyo-maps-${group}-`));
          let result: Awaited<ReturnType<typeof packAtlas>>;
          try {
            const shipped = await withMaps(tmp ? await resampleInputs(inputs, shipScale / groupScale, tmp, (frame) => masterFile(frame, allowPending)) : inputs, owners, mapDir);
            result = await packAtlas(group, shipped, config.atlasDir, { padding: config.atlas.padding, maxSize: config.atlas.maxSize, scale: shipScale, masterScale: groupScale, quantize: config.atlas.quantize, quality: config.atlas.quality, pot: config.atlas.pot, isoTile: cellPx(config, shipScale), animations: clipsOf(targets, new Set(inputs.map((input) => input.name))), emitters: emittersOf(targets, new Set(inputs.map((input) => input.name))) });
          } finally {
            if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
            fs.rmSync(mapDir, { recursive: true, force: true });
          }
          results.push({ group, png: result.png, frames: result.frames.length, skipped: [...skipped, ...result.skipped.map((s) => `${s} (overflow)`)] });
          emit({ type: 'done', step: 'pack', target: group, message: `${result.frames.length} frames, ${result.width}x${result.height}${skipped.length ? `; skipped ${skipped.length}` : ''}` });
        }
        for (const s of skipped) emit({ type: 'warn', step: 'pack', target: group, message: `skipped ${s}` });
      } catch (error) {
        emit({ type: 'error', step: 'pack', target: group, message: error instanceof Error ? error.message : String(error) });
      }
    }
    writeScene();
    return results;
  };

  /** `scene.json` in the atlas folder: the `scene` of the project. A weather that names a target with no particles is reported. */
  const writeScene = (): void => {
    const file = path.join(config.atlasDir, 'scene.json');
    const emitters = new Set(manifest.filter((target) => target.particles).map((target) => target.target));
    const fromLights = [...Object.entries(config.rig?.materials ?? {}).map(([name, material]) => [`material "${name}"`, material.emitter] as const), ['rig.lights', config.rig?.lights?.emitter] as const];
    for (const [where, emitter] of fromLights) if (emitter && !emitters.has(emitter)) emit({ type: 'warn', step: 'pack', target: 'scene', message: `${where} names the emitter ${emitter}, which is no target with "particles"` });
    if (!config.scene) {
      fs.rmSync(file, { force: true });
      return;
    }
    for (const [name, weather] of Object.entries(config.scene.weather)) {
      const unknown = weather.emitters.filter((emitter) => !emitters.has(emitter));
      if (unknown.length) emit({ type: 'warn', step: 'pack', target: 'scene', message: `weather "${name}" names ${unknown.join(', ')}, which ${unknown.length === 1 ? 'is no target' : 'are no targets'} with "particles"` });
    }
    fs.mkdirSync(config.atlasDir, { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ app: 'ukiyo', version: '1', ...config.scene }, null, 2)}\n`);
  };

  return { sheet, pack };
}
