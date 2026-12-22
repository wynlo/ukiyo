import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { assetNames, splitRef, type SplitTarget, type Target } from '../manifest.js';
import { readMeta, stagePath, targetDir, type PartMeta, type PartRig } from '../meta.js';
import { alphaBounds, anchorFraction } from '../ops/crop.js';
import { register, tintRaster } from '../ops/register.js';
import { aspectPad, declaredAspect } from '../ops/aspect.js';
import { readRaster, toSharp, writePng, type Raster } from '../ops/raster.js';
import { assignSoftEdges, band, jointCap, moveIslands, moveThinStrips, blendFill, clear, cutToFinal, dilate, masked, newPixels, opaqueOutside, rebuildError, resampleEdit, selectPiece } from '../ops/split.js';
import { detectLights, findLitCopies, type LightPoint } from '../ops/lights.js';
import type { Core } from './core.js';
import type { LightsSteps } from './lights.js';

export type SplitSteps = ReturnType<typeof createSplitSteps>;

/** `ukiyo final` of split targets and of rigged parts. */
export function createSplitSteps(core: Core, lights: LightsSteps) {
  const { config, manifest, emit, frameNameOf, scaleFor, byName, basePivot } = core;
  const { lightRules, emitsOf, isLightSource } = lights;

  /**
   * Cut the base into its outputs (see `ops/split.ts`). Every output is
   * cropped to its art, padded to the declared aspect ratio about its
   * centre, and records where it sits on the base (`part`).
   */
  /**
   * Places each part of a rigged parts target: the root at (0, 0), every other
   * part so its joint lands on `at` in its parent's px. Writes `part` like a split.
   */
  const assembleRig = async (target: Extract<Target, { compose: 'parts' }>, meta: ReturnType<typeof readMeta>, outputs: string[]): Promise<void> => {
    const rig = target.rig!;
    const placed = new Map<string, { x: number; y: number }>([[rig.root, { x: 0, y: 0 }]]);
    const place = (name: string, seen: string[] = []): { x: number; y: number } | null => {
      const done = placed.get(name);
      if (done) return done;
      const bone = rig.bones[name];
      if (!bone || seen.includes(name)) return null;
      const parent = place(bone.parent ?? rig.root, [...seen, name]);
      if (!parent) return null;
      const joint = jointOf(name);
      const at = { x: parent.x + bone.at[0] - joint[0], y: parent.y + bone.at[1] - joint[1] };
      placed.set(name, at);
      return at;
    };
    /** A bone's joint in its written final: a mirrored part has its joint mirrored too. */
    const jointOf = (name: string): [number, number] => {
      const bone = rig.bones[name]!;
      const width = meta.assets[name]?.width ?? 0;
      return bone.mirror ? [width - bone.joint[0], bone.joint[1]] : bone.joint;
    };
    const root = meta.assets[rig.root];
    if (!root?.width || !root.height) {
      meta.warnings.push(`rig root "${rig.root}" has no final; the parts were not assembled.`);
      return;
    }
    for (const name of outputs) {
      const asset = meta.assets[name];
      if (!asset?.width || !asset.height) continue;
      if (name === rig.root) {
        const content = root.content ?? { x: 0, y: 0, width: root.width, height: root.height };
        const pivot = rig.pivot ?? [content.x + content.width / 2, content.y + content.height];
        asset.part = { base: frameNameOf(`${target.target}/${rig.root}`), baseWidth: root.width, baseHeight: root.height, x: 0, y: 0, joint: { x: pivot[0], y: pivot[1] }, z: 0, role: 'plate', ...(rig.animations ? { animations: rig.animations } : {}) };
        continue;
      }
      const bone = rig.bones[name];
      const at = place(name);
      if (!bone || !at) {
        meta.warnings.push(`part "${name}" has no bone in rig.bones, or its parent chain does not reach "${rig.root}"; it is not placed.`);
        continue;
      }
      if (bone.material && !config.rig?.materials[bone.material]) meta.warnings.push(`part ${name}: material "${bone.material}" is not in rig.materials`);
      if (bone.mirror) {
        await mirrorPng(stagePath(config, target.target, 'final', name));
        if (asset.content) asset.content = { ...asset.content, x: asset.width - asset.content.x - asset.content.width };
      }
      const joint = jointOf(name);
      const motion = partRig(bone.material, bone.motion);
      // Every bone hangs from the root unless it is planted, so it moves with the body.
      const parent = bone.planted ? {} : { parent: bone.parent ?? rig.root };
      asset.part = { base: frameNameOf(`${target.target}/${rig.root}`), baseWidth: root.width, baseHeight: root.height, x: at.x, y: at.y, joint: { x: joint[0], y: joint[1] }, z: bone.z, role: 'piece', ...parent, ...(motion ? { rig: motion } : {}) };
    }
  };

  /** Mirrors a PNG left to right in place. */
  const mirrorPng = async (file: string): Promise<void> => {
    const flipped = await sharp(file).flop().png().toBuffer();
    fs.writeFileSync(file, flipped);
  };

  /** A part's motion: its material's bands, with the part's own overrides. */
  const partRig = (name: string | undefined, motion?: { rest?: PartRig['rest']; use?: PartRig['use']; gust?: PartRig['gust'] }): PartRig | undefined => {
    const material = name ? config.rig?.materials[name] : undefined;
    if (!material) return undefined;
    return {
      material: name!,
      ...((motion?.rest ?? material.rest) ? { rest: motion?.rest ?? material.rest } : {}),
      ...((motion?.use ?? material.use) ? { use: motion?.use ?? material.use } : {}),
      ...((motion?.gust ?? material.gust) ? { gust: motion?.gust ?? material.gust } : {}),
      lag: material.lag,
      stagger: config.rig?.stagger ?? 0,
      ...(material.phases ? { phases: material.phases } : {}),
    };
  };

  const finalizeSplit = async (authored: SplitTarget, meta: ReturnType<typeof readMeta>): Promise<void> => {
    const [baseName, baseAsset] = splitRef(authored.base);
    // Piece coordinates are base-final px at `pieceScale`: bring them to the base's current scale.
    const baseTargetDef = manifest.find((t) => t.target === baseName);
    const baseScale = (baseTargetDef ? readMeta(config, baseTargetDef).finalScale : undefined) ?? (baseTargetDef ? scaleFor(baseTargetDef) : config.atlas.scale);
    const k = baseScale / (authored.pieceScale ?? 2);
    const at = (v: number) => v * k;
    const target: SplitTarget =
      k === 1
        ? authored
        : {
            ...authored,
            pieces: authored.pieces.map((piece) => ({
              ...piece,
              ...(piece.box ? { box: piece.box.map(at) as [number, number, number, number] } : {}),
              ...(piece.poly ? { poly: piece.poly.map(([x, y]) => [at(x), at(y)] as [number, number]) } : {}),
              ...(piece.seeds ? { seeds: piece.seeds.map(([x, y]) => [at(x), at(y)] as [number, number]) } : {}),
              joint: [at(piece.joint[0]), at(piece.joint[1])] as [number, number],
              ...(piece.cap !== undefined ? { cap: at(piece.cap) } : {}),
            })),
            // Hand light points are base px at `lightScale` (else `pieceScale`).
            ...(authored.lights
              ? {
                  lights: Object.fromEntries(
                    Object.entries(authored.lights).map(([id, hand]) => {
                      const kl = baseScale / (authored.lightScale ?? authored.pieceScale ?? 2);
                      return [id, { ...hand, points: hand.points.map((p) => ({ ...p, x: p.x * kl, y: p.y * kl, radius: p.radius * kl })) }];
                    }),
                  ),
                }
              : {}),
          };
    const baseFinalFile = stagePath(config, baseName, 'final', baseAsset);
    const baseCutFile = stagePath(config, baseName, 'cut', baseAsset);
    if (!fs.existsSync(baseFinalFile) || !fs.existsSync(baseCutFile)) throw new Error(`base ${target.base} has no final yet; run \`ukiyo final ${baseName}\` first`);
    const base = await readRaster(baseFinalFile);
    const { width, height } = base;
    const map = cutToFinal(await readRaster(baseCutFile), base);
    const baseCut = await readRaster(baseCutFile);
    const warnings: string[] = [];
    /** Generated edits with no cut file: their pieces cannot be rebuilt. */
    const missingCuts: string[] = [];

    /** A generated edit (cut) resampled onto the base's final canvas. */
    const registered = async (id: string, tinted: boolean): Promise<Raster | null> => {
      const file = stagePath(config, target.target, 'cut', id);
      if (!fs.existsSync(file)) {
        missingCuts.push(id);
        warnings.push(`${id}: no cut edit; run \`ukiyo gen ${target.target}\` and \`ukiyo cut ${target.target}\``);
        return null;
      }
      const edit = await readRaster(file);
      const transform = register(tinted ? tintRaster(baseCut, target.baseTint) : baseCut, edit);
      meta.assets[id] = { ...(meta.assets[id] ?? { name: id, status: 'pending' }), registration: { iou: Number(transform.iou.toFixed(3)), scale: Number(transform.scale.toFixed(4)), coverage: 0 } };
      if (transform.iou < 0.8) warnings.push(`${id}: weak registration (overlap ${transform.iou.toFixed(2)}); the edit may have moved or reshaped the base.`);
      const out = resampleEdit(edit, transform, map, width, height);
      // Kept for the author: the edit on the base canvas, to pick piece boxes and check the fit.
      const preview = path.join(targetDir(config, target.target), 'registered', `${id}.png`);
      fs.mkdirSync(path.dirname(preview), { recursive: true });
      await writePng(out, preview);
      return out;
    };

    // Sources: the base, and each add's new pixels.
    const sources = new Map<string, Raster>([['base', base]]);
    const tintedBase = tintRaster(base, target.baseTint);
    for (const entry of target.add) {
      const edit = await registered(entry.id, true);
      if (!edit) continue;
      const bb = alphaBounds(base)!;
      sources.set(entry.id, newPixels(tintedBase, edit, target.diffThreshold, Math.max(12, Math.round(bb.width * bb.height * 0.0008))));
    }

    // Masks, in list order: a pixel belongs to the first piece that selects it.
    const taken = new Map<string, Uint8Array>();
    const masks = new Map<string, Uint8Array>();
    for (const piece of target.pieces) {
      const from = piece.from ?? 'base';
      const source = sources.get(from);
      if (!source) continue;
      const used = taken.get(from) ?? new Uint8Array(width * height);
      const mask = selectPiece(source, piece, used);
      let count = 0;
      for (let p = 0; p < mask.length; p += 1) {
        if (mask[p]) {
          used[p] = 1;
          count += 1;
        }
      }
      taken.set(from, used);
      masks.set(piece.id, mask);
      if (count === 0) warnings.push(`piece ${piece.id}: the mask selects no pixels`);
    }
    // A piece that selects nothing would delete its final. Keep every existing final instead.
    const empty = target.pieces.filter((piece) => masks.has(piece.id) && !masks.get(piece.id)!.some(Boolean) && fs.existsSync(stagePath(config, target.target, 'final', piece.id)));
    if (empty.length > 0) throw new Error(`cannot rebuild: the mask of ${empty.map((piece) => piece.id).join(', ')} selects no pixels on the base. The existing finals are kept. Check the piece boxes and \`pieceScale\`.`);

    // Thin strips and soft edge pixels go to the art they border; halo with no solid art near it is dropped.
    const halos = new Map<string, Uint8Array>();
    for (const [from, source] of sources) {
      const ownPieces = target.pieces.filter((piece) => (piece.from ?? 'base') === from && masks.has(piece.id));
      const own = ownPieces.map((piece) => masks.get(piece.id)!);
      if (!own.length) continue;
      moveThinStrips(source, own);
      moveIslands(source, own, ownPieces.map((piece) => piece.seeds));
      halos.set(from, assignSoftEdges(source, own, 2));
    }

    // The plate and each add's rest: the source minus its moving pieces, with a seam band kept along each cut.
    const rests = new Map<string, Raster>();
    for (const [from, source] of sources) {
      const out = masked(source, new Uint8Array(width * height).fill(1));
      const halo = halos.get(from);
      if (halo) clear(out, halo);
      const removed = new Uint8Array(width * height);
      for (const piece of target.pieces) {
        if ((piece.from ?? 'base') !== from || piece.mode === 'cover') continue;
        const mask = masks.get(piece.id)!;
        for (let p = 0; p < mask.length; p += 1) if (mask[p]) removed[p] = 1;
      }
      const stays = opaqueOutside(source, removed);
      const seam = band(removed, stays, width, height, target.seam);
      // Only solid pixels stay in the band: a soft edge pixel drawn twice (plate and piece) would darken.
      for (let p = 0; p < removed.length; p += 1) if (seam[p] && (source.data[p * 4 + 3] ?? 0) >= 250) removed[p] = 0;
      // Joint caps of root pieces stay on the plate.
      for (const piece of target.pieces) {
        if ((piece.from ?? 'base') !== from || piece.mode === 'cover' || piece.parent || !piece.cap) continue;
        const cap = jointCap(masks.get(piece.id)!, piece.joint, piece.cap, width);
        for (let p = 0; p < cap.length; p += 1) if (cap[p] && (source.data[p * 4 + 3] ?? 0) >= 250) removed[p] = 0;
      }
      clear(out, removed);
      rests.set(from, out);
    }
    const plate = rests.get('base')!;
    if (target.plate) {
      const fill = await registered('plate', false);
      const region = new Uint8Array(width * height);
      for (const piece of target.pieces) {
        if ((piece.from ?? 'base') !== 'base' || piece.mode !== 'fill') continue;
        const mask = masks.get(piece.id)!;
        for (let p = 0; p < mask.length; p += 1) if (mask[p]) region[p] = 1;
      }
      if (fill) blendFill(plate, fill, dilate(region, width, height, 4), 3);
    }

    // Pieces, each with a seam band and the joint caps of its children, so a joint between two moving pieces stays closed too.
    const pieceRasters = new Map<string, Raster>();
    for (const piece of target.pieces) {
      const mask = masks.get(piece.id);
      const source = sources.get(piece.from ?? 'base');
      if (!mask || !source) continue;
      const withChildren = new Uint8Array(mask);
      for (const child of target.pieces.filter((c) => c.parent === piece.id)) {
        const childMask = masks.get(child.id);
        if (!childMask) continue;
        const seam = band(childMask, mask, width, height, target.seam);
        for (let p = 0; p < seam.length; p += 1) if (seam[p] && (source.data[p * 4 + 3] ?? 0) >= 250) withChildren[p] = 1;
        if (child.cap) {
          const cap = jointCap(childMask, child.joint, child.cap, width);
          for (let p = 0; p < cap.length; p += 1) if (cap[p] && (source.data[p * 4 + 3] ?? 0) >= 250) withChildren[p] = 1;
        }
      }
      pieceRasters.set(piece.id, masked(source, withChildren));
    }

    // The rebuild check: plate, adds and pieces over each other give the base back.
    const ignore = new Uint8Array(width * height);
    for (const piece of target.pieces) {
      if (piece.mode !== 'fill') continue;
      const mask = masks.get(piece.id);
      if (mask) for (let p = 0; p < mask.length; p += 1) if (mask[p]) ignore[p] = 1;
    }
    for (const entry of target.add) {
      const source = sources.get(entry.id);
      if (source) for (let p = 0; p < width * height; p += 1) if ((source.data[p * 4 + 3] ?? 0) > 0) ignore[p] = 1;
    }
    const baseHalo = halos.get('base');
    if (baseHalo) for (let p = 0; p < baseHalo.length; p += 1) if (baseHalo[p]) ignore[p] = 1;
    // Cover pieces lie on a plate that still has them; only the pieces cut out of it must fill their holes.
    const layered = [plate, ...target.pieces.filter((piece) => (piece.from ?? 'base') === 'base' && piece.mode !== 'cover').map((piece) => pieceRasters.get(piece.id)).filter((r): r is Raster => Boolean(r))];
    const error = rebuildError(layered, base, ignore);
    if (error.share > 0.002) warnings.push(`rebuild: ${(error.share * 100).toFixed(2)}% of the base differs by more than 24 (max ${Math.round(error.max)}); a piece may overlap another.`);

    // Lights: one per lit region of each piece that emits (its material's `emits`), in base px.
    // A locked hand list for a piece replaces what is found on it.
    const rules = lightRules();
    const lights: LightPoint[] = [];
    for (const piece of target.pieces) {
      const from = piece.from ?? 'base';
      const hand = target.lights?.[piece.id];
      if (hand?.locked) {
        lights.push(...hand.points.map((p) => ({ color: '#ffffff', intensity: 1, ...p, piece: piece.id, from })));
        continue;
      }
      const mode = emitsOf(piece.material);
      const raster = pieceRasters.get(piece.id);
      if (!mode || !raster) continue;
      const found = detectLights(raster, mode, rules, masks.get(piece.id));
      if (found.length === 0) warnings.push(`piece ${piece.id}: material "${piece.material}" emits light, but no lit region was found`);
      lights.push(...found.map((l) => ({ ...l, piece: piece.id, from })));
    }
    // Lit copies left on the plate: a plan may cut only some lanterns of a row, or some candles of a
    // rack. Each copy of an emitting piece that stays on the plate gives the piece's lights there, with
    // no piece: the plate carries them. A locked `plate` entry replaces what is found.
    const plateHand = target.lights?.plate;
    if (plateHand?.locked) lights.push(...plateHand.points.map((p) => ({ color: '#ffffff', intensity: 1, ...p, from: 'base' })));
    else {
      const templates = target.pieces
        .filter((piece) => (piece.from ?? 'base') === 'base' && masks.has(piece.id))
        .map((piece) => ({ id: piece.id, mask: masks.get(piece.id)!, lights: lights.filter((l) => l.piece === piece.id) }))
        .filter((template) => template.lights.length > 0);
      if (templates.length > 0) {
        const exclude = new Uint8Array(width * height);
        for (const piece of target.pieces) {
          const mask = masks.get(piece.id);
          if ((piece.from ?? 'base') === 'base' && mask) for (let p = 0; p < mask.length; p += 1) if (mask[p]) exclude[p] = 1;
        }
        const copies = findLitCopies(base, templates, dilate(exclude, width, height, 3));
        for (const copy of copies) {
          // The copy is not the piece: its lights belong to no piece.
          lights.push(...copy.lights.map(({ x, y, radius, color, intensity }) => ({ x, y, radius, color, intensity, from: 'base' })));
          warnings.push(`lights: a copy of lit piece ${copy.of} stays on the plate at (${copy.x}, ${copy.y}) and gives light there; cut it as a piece if it should move`);
        }
      }
    }
    // A light source with no emitting piece: the lit regions of the whole base stay with the plate.
    const [bn, ba] = splitRef(target.base);
    const baseTarget = byName.get(bn);
    if (lights.length === 0 && baseTarget && isLightSource(baseTarget, ba)) lights.push(...detectLights(base, 'lit', rules).map((l) => ({ ...l, from: 'base' })));
    if (lights.length) meta.lights = lights;
    else delete meta.lights;

    // A piece whose edit is gone cannot be rebuilt. Keep every existing final, so the split is never half new and half old.
    if (missingCuts.length > 0) throw new Error(`cannot rebuild: no cut edit for ${missingCuts.join(', ')}. The existing finals are kept. Run \`ukiyo gen ${target.target}\` and \`ukiyo cut ${target.target}\` first.`);

    // Write every output: cropped to its art, padded to the declared aspect about its centre.
    const declared = declaredAspect(config, target);
    const baseFrame = frameNameOf(target.base);
    const owner = byName.get(baseName)!;
    const baseAnchor = basePivot(owner, splitRef(target.base)[1], { x: 0, y: 0, width, height }) ?? anchorFraction(config.kinds[owner.kind]?.anchor ?? 'bottom-center');
    const iso = readMeta(config, owner).assets[splitRef(target.base)[1]]?.iso;
    const write = async (name: string, raster: Raster, role: PartMeta['role'], joint: [number, number] | null, z: number, extra: Partial<PartMeta> = {}) => {
      const bounds = alphaBounds(raster, 0);
      const file = stagePath(config, target.target, 'final', name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (!bounds) {
        warnings.push(`${name}: empty; nothing written`);
        if (fs.existsSync(file)) fs.rmSync(file);
        return;
      }
      const padBy = 2;
      const left = Math.max(0, bounds.x - padBy);
      const top = Math.max(0, bounds.y - padBy);
      const w = Math.min(width, bounds.x + bounds.width + padBy) - left;
      const h = Math.min(height, bounds.y + bounds.height + padBy) - top;
      const pad = declared ? aspectPad(w, h, declared.ratio, 'center') : { width: w, height: h, dx: 0, dy: 0 };
      const crop = await toSharp(raster).extract({ left, top, width: w, height: h }).png().toBuffer();
      await sharp({ create: { width: pad.width, height: pad.height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
        .composite([{ input: crop, left: pad.dx, top: pad.dy }])
        .png()
        .toFile(file);
      const x = left - pad.dx;
      const y = top - pad.dy;
      const jx = joint ? joint[0] : x + pad.width / 2;
      const jy = joint ? joint[1] : y + pad.height / 2;
      meta.assets[name] = {
        ...(meta.assets[name] ?? { name, status: 'pending' }),
        name,
        width: pad.width,
        height: pad.height,
        content: { x: pad.dx, y: pad.dy, width: w, height: h },
        // The atlas pivot is the base's anchor point, like a layer, so tools that stack frames by pivot line them up.
        anchor: { x: (baseAnchor.x * width - x) / pad.width, y: (baseAnchor.y * height - y) / pad.height },
        iso,
        part: { base: baseFrame, baseWidth: width, baseHeight: height, x, y, joint: { x: jx - x, y: jy - y }, z, role, ...extra },
      };
    };
    const outputs = assetNames(target);
    if (outputs.includes('plate')) await write('plate', plate, 'plate', null, 0);
    for (const [i, entry] of target.add.entries()) {
      const rest = rests.get(entry.id);
      if (rest && entry.rest) await write(entry.id, rest, 'add', null, 0.5 + i * 0.01);
    }
    for (const [i, piece] of target.pieces.entries()) {
      const raster = pieceRasters.get(piece.id);
      if (piece.material && !config.rig?.materials[piece.material]) warnings.push(`piece ${piece.id}: material "${piece.material}" is not in rig.materials`);
      const rig = partRig(piece.material, piece.motion);
      if (raster) await write(piece.id, raster, 'piece', [piece.joint[0], piece.joint[1]], piece.z ?? i + 1, { mode: piece.mode, ...(piece.parent ? { parent: piece.parent } : {}), ...(rig ? { rig } : {}) });
    }
    // Each output carries its lights in its own px: a piece its own, the plate those of no piece.
    for (const name of assetNames(target)) {
      const asset = meta.assets[name];
      if (!asset?.part) continue;
      const own = lights.filter((l) => (l.piece ? l.piece === name : name === 'plate'));
      if (own.length) asset.lights = own.map((l) => ({ ...l, x: Math.round((l.x - asset.part!.x) * 100) / 100, y: Math.round((l.y - asset.part!.y) * 100) / 100 }));
      else delete asset.lights;
    }
    meta.warnings = [...meta.warnings.filter((w) => !w.startsWith('split ')), ...warnings.map((w) => `split ${w}`)];
    for (const warning of warnings) emit({ type: 'warn', step: 'final', target: target.target, message: warning });
  };

  return { partRig, finalizeSplit, assembleRig };
}
