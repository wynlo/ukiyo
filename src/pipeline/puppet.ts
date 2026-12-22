import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { assetNames, splitRef, type PuppetTarget, type Target } from '../manifest.js';
import { readMeta, stagePath, targetDir } from '../meta.js';
import { alphaBounds, anchorFraction } from '../ops/crop.js';
import { register } from '../ops/register.js';
import { aspectPad, declaredAspect } from '../ops/aspect.js';
import { readRaster, toSharp, type Raster } from '../ops/raster.js';
import { cutToFinal, resampleEdit } from '../ops/split.js';
import { limbTraits, matchLimbs } from '../ops/limbs.js';
import { bendRaster } from '../ops/bend.js';
import type { BendLine } from '../motion/pose.js';
import { headOf, presetClip, turnClips } from '../ops/motion.js';
import { coveredBy, contactWith, cutLimb, estimateJoint, faceOn, flipRaster, limbPixels, lockBody, markBody, pickMarker, posePuppet, registerBody, removedArt, shareOverBody, type LimbRegion, type RemovedArt, type PuppetPart } from '../ops/puppet.js';
import { fileSha } from '../approved.js';
import type { Core } from './core.js';
import type { SplitSteps } from './split.js';

export type PuppetSteps = ReturnType<typeof createPuppetSteps>;

/** The body of a puppet, and `ukiyo final` of puppet targets. */
export function createPuppetSteps(core: Core, split: SplitSteps) {
  const { config, emit, backgroundFor, byName, basePivot, frameNameOf } = core;
  const { partRig } = split;

  // ---- puppet ----------------------------------------------------------------------

  const PUPPET_CANVAS = 1024;
  const IDENTITY = { factor: 1, cutX: 0, cutY: 0, finalX: 0, finalY: 0 };

  /** A raster on the target's background, for the model. */
  const writeOnBackground = async (target: Target, raster: Raster, file: string): Promise<void> => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    await toSharp(raster).flatten({ background: backgroundFor(target) }).png().toFile(file);
  };

  /**
   * The approved character on the canvas every edit of a puppet uses. The body
   * and the limbs are drawn on this one canvas, so each limb edit shows the
   * body and the finished character in the same place and at the same size.
   */
  const puppetCanvas = async (target: PuppetTarget): Promise<Raster> => {
    const [name, asset] = splitRef(target.base);
    const cutFile = stagePath(config, name, 'cut', asset);
    if (!fs.existsSync(cutFile)) throw new Error(`base ${target.base} is not cut yet; run \`ukiyo cut ${name}\``);
    const raster = await readRaster(cutFile);
    const box = alphaBounds(raster);
    if (!box) throw new Error(`base ${target.base} is empty`);
    const crop = await toSharp(raster).extract({ left: box.x, top: box.y, width: box.width, height: box.height }).png().toBuffer();
    const size = PUPPET_CANVAS;
    const scaled = await sharp(crop).resize(Math.round(size * 0.8), Math.round(size * 0.72), { fit: 'inside' }).png().toBuffer();
    const m = await sharp(scaled).metadata();
    const canvas = await sharp({ create: { width: size, height: size, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
      .composite([{ input: scaled, left: Math.round((size - (m.width ?? size)) / 2), top: Math.round((size - (m.height ?? size)) / 2) }])
      .png()
      .toBuffer();
    return readRaster(canvas);
  };

  /** The body edit registered to the character on the puppet canvas, and the body there. */
  const puppetBody = async (target: PuppetTarget, character: Raster) => {
    const file = stagePath(config, target.target, 'cut', 'body');
    if (!fs.existsSync(file)) throw new Error(`no cut body; run \`ukiyo gen ${target.target}\` and \`ukiyo cut ${target.target}\` first`);
    const edit = await readRaster(file);
    const transform = registerBody(character, edit);
    const locked = lockBody(character, resampleEdit(edit, transform, IDENTITY, character.width, character.height));
    return { edit, transform, locked };
  };

  /** The marker colour of a puppet. Once limbs are drawn on one, `meta` keeps it. */
  const puppetMarker = (target: PuppetTarget, meta: ReturnType<typeof readMeta>, character: Raster): string => {
    const marker = target.marker ?? meta.marker;
    if (marker) return marker;
    const picked = pickMarker(character, backgroundFor(target));
    if (picked.distance < target.diffThreshold) {
      emit({ type: 'warn', step: 'gen', target: target.target, message: `the character has colours close to every marker colour (closest: ${Math.round(picked.distance)}, needs ${target.diffThreshold}). Limb pixels of that colour can be lost. Check registered/joints.png, or set "marker".` });
    }
    return picked.hex;
  };

  /** Writes `turn` on the body of a front view. Returns the meta of its side view. */
  const turnOf = (target: PuppetTarget, meta: ReturnType<typeof readMeta>) => {
    const turn = target.turn!;
    const side = byName.get(turn.side) as PuppetTarget;
    const sideMeta = readMeta(config, side);
    const missing = assetNames(side).filter((id) => !sideMeta.assets[id]?.part || !fs.existsSync(stagePath(config, side.target, 'final', id)));
    if (missing.length > 0) throw new Error(`turn: ${side.target} has no final for ${missing.join(', ')}. Run \`ukiyo final ${side.target}\` first.`);
    const view = (of: PuppetTarget, from: ReturnType<typeof readMeta>) => {
      const limbs = of.limbs.map((limb) => limb.id);
      const body = from.assets.body!.part!;
      const head = from.assets[headOf(limbs)!]!;
      const part = head.part!;
      const content = head.content ?? { x: 0, y: 0, width: head.width!, height: head.height! };
      const [x, y] = [part.x - body.joint.x, part.y - body.joint.y];
      return { limbs, bend: of.bend?.id, face: turn.face, joint: { x: x + part.joint.x, y: y + part.joint.y }, centre: { x: x + content.x + content.width / 2, y: y + content.y + content.height / 2 } };
    };
    meta.assets.body!.part!.turn = { side: frameNameOf(`${side.target}/body`), durationMs: turn.durationMs, ...turnClips(view(side, sideMeta), view(target, meta), turn.durationMs) };
    return sideMeta;
  };

  /**
   * Builds a puppet on the base's final canvas: the body, and each limb at its
   * place with its joint. Writes `part` like a rigged `parts` target, so
   * `pack` and the game read both the same way.
   */
  const finalizePuppet = async (target: PuppetTarget, meta: ReturnType<typeof readMeta>): Promise<void> => {
    const [baseName, baseAsset] = splitRef(target.base);
    const baseFinalFile = stagePath(config, baseName, 'final', baseAsset);
    if (!fs.existsSync(baseFinalFile)) throw new Error(`base ${target.base} has no final yet; run \`ukiyo final ${baseName}\` first`);
    const cutFromArt = new Set(target.limbs.filter((limb) => !limb.draw && !limb.mirror).map((limb) => limb.id));
    const mirrored = new Set(target.limbs.filter((limb) => limb.mirror).map((limb) => limb.id));
    const missing = assetNames(target).filter((id) => !cutFromArt.has(id) && !mirrored.has(id) && !fs.existsSync(stagePath(config, target.target, 'cut', id)));
    if (missing.length > 0) throw new Error(`no cut edit for ${missing.join(', ')}. The existing finals are kept. Run \`ukiyo gen ${target.target}\` and \`ukiyo cut ${target.target}\` first.`);
    const warnings: string[] = [];
    const base = await readRaster(baseFinalFile);
    const character = await puppetCanvas(target);
    const marker = cutFromArt.size < target.limbs.length ? puppetMarker(target, meta, character) : undefined;
    const { edit: bodyEdit, transform, locked: canvasBody } = await puppetBody(target, character);

    // The final canvas, with room on every side for a limb that reaches past the approved art.
    const margin = Math.round(Math.max(base.width, base.height) * 0.25);
    const width = base.width + margin * 2;
    const height = base.height + margin * 2;
    const approved = await readRaster(await toSharp(base).extend({ top: margin, bottom: margin, left: margin, right: margin, background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer());
    const map = cutToFinal(character, approved);

    // The choice between the approved pixels and the whole edit was made on the canvas the limbs were drawn on.
    const { changed, outside, redrawn } = canvasBody;
    const bodyOnFinal = resampleEdit(bodyEdit, transform, map, width, height);
    const body = lockBody(approved, bodyOnFinal, { redrawn }).raster;
    meta.assets.body = { ...meta.assets.body!, registration: { iou: Number(transform.iou.toFixed(3)), scale: Number(transform.scale.toFixed(4)), coverage: Number(changed.toFixed(3)) } };
    // The limbs are the difference to the body, so a new drawing of the body gives wrong limbs.
    if (redrawn && cutFromArt.size > 0) throw new Error(`body: the edit drew the body again (${Math.round(changed * 100)}% of the character changed, ${Math.round(outside * 100)}% is outside it), so the limbs cannot be cut from the approved art. The existing finals are kept. Run \`ukiyo gen --force ${target.target}\`.`);
    if (redrawn) warnings.push(`body: the edit drew the body again (${Math.round(changed * 100)}% of the character changed, ${Math.round(outside * 100)}% is outside it), so the body is the edit and not the approved pixels. Compare them in registered/joints.png, and redo the body if its shape is wrong.`);
    else if (changed < 0.002) warnings.push('body: the edit removed nothing. The limbs are still on the body: redo it.');

    const rasters = new Map<string, Raster>([['body', body]]);
    const marked = marker ? markBody(canvasBody.raster, marker) : null;
    const cutJoints = new Map<string, [number, number]>();
    const order = new Map<string, number>();
    const floats = new Set(target.limbs.filter((limb) => limb.floating).map((limb) => limb.id));

    // The limbs are the art the body edit removed. A `cut` box gives the place of a limb; the id gives it otherwise.
    const limbArt = new Map<string, { art: RemovedArt; regions: LimbRegion[] }>();
    const inBox = (cut: readonly number[], x: number, y: number) => {
      const u = (x - margin) / base.width;
      const v = (y - margin) / base.height;
      return u >= cut[0]! && v >= cut[1]! && u < cut[0]! + cut[2]! && v < cut[1]! + cut[3]!;
    };
    const boxes = target.limbs.flatMap((limb) => (limb.cut ? [limb.cut] : []));
    for (const limb of target.limbs) {
      if (!limb.cut) continue;
      const art = removedArt(approved, body, (x, y) => inBox(limb.cut!, x, y));
      if (art.regions.length === 0) throw new Error(`${limb.id}: the body edit removed nothing inside its "cut" box. The existing finals are kept. Check the box, or redo the body.`);
      limbArt.set(limb.id, { art, regions: art.regions });
    }
    const named = target.limbs.filter((limb) => !limb.draw && !limb.cut && !limb.mirror).map((limb) => limb.id);
    if (named.length > 0) {
      const art = removedArt(approved, body, (x, y) => !boxes.some((box) => inBox(box, x, y)));
      const match = matchLimbs(approved, body, art, named);
      if (match.missing.length > 0) throw new Error(`${match.missing.join(', ')}: not found. The body edit removed ${art.regions.length} separate ${art.regions.length === 1 ? 'area' : 'areas'} for ${named.length} limbs. The existing finals are kept. If two limbs touch in the approved art, set "cut" boxes. If another part hides the limb, set "draw": true. If the limb is still on the body, redo the body.`);
      if (match.spare > 0) warnings.push(`the body edit removed ${match.spare} ${match.spare === 1 ? 'area that fits' : 'areas that fit'} no limb, so that art is in no part. Add the limb, or redo the body.`);
      for (const [a, b] of match.unsure) warnings.push(`${a}, ${b}: the names do not show which limb is which, so they may be swapped. Check them, or set "cut".`);
      for (const [id, regions] of match.regions) limbArt.set(id, { art, regions });
    }
    // A limb that hangs from another limb is cut after it, and its joint and root are on that limb.
    const limbOf = new Map(target.limbs.map((limb) => [limb.id, limb]));
    // A mirrored limb comes after the limb it copies.
    const depth = (id: string): number => Math.max(0, ...[limbOf.get(id)!.parent, limbOf.get(id)!.mirror].flatMap((next) => (next ? [1 + depth(next)] : [])));
    for (const limb of [...target.limbs].sort((a, b) => depth(a.id) - depth(b.id))) {
      const own = limbArt.get(limb.id);
      if (own) {
        const hub = rasters.get(limb.parent ?? 'body')!;
        const hubZ = limb.parent ? order.get(limb.parent)! : 0;
        const regions = limb.parent ? own.regions.map(({ pixels }) => ({ pixels, contact: contactWith(pixels, own.art.mask, hub) })) : own.regions;
        if (regions.every((region) => region.contact.length === 0)) floats.add(limb.id);
        const z = limb.z ?? (limb.parent ? hubZ + (floats.has(limb.id) ? 0.5 : -0.5) : floats.has(limb.id) || shareOverBody(regions, body) > 0.5 ? 1 : limbTraits(limb.id).kind === 'tail' ? -2 : -1);
        order.set(limb.id, z);
        const piece = cutLimb(approved, hub, own.art.mask, regions, z < hubZ);
        rasters.set(limb.id, piece.raster);
        if (piece.joint) cutJoints.set(limb.id, piece.joint);
        const { registration: _registration, drawnOn: _drawnOn, ...kept } = meta.assets[limb.id] ?? { name: limb.id, status: 'pending' as const };
        meta.assets[limb.id] = kept;
        continue;
      }
      if (limb.mirror) {
        const source = limbOf.get(limb.mirror)!;
        order.set(limb.id, limb.z ?? order.get(source.id)!);
        // The mirror line runs between the two joints, so the flipped joint lies on this limb's joint.
        const line = limb.joint && source.joint ? [(limb.joint[0] + source.joint[0]) / 2, limb.joint[1] - source.joint[1]] : [0.5, 0];
        rasters.set(limb.id, flipRaster(rasters.get(source.id)!, line[0]! * base.width + margin, Math.round(line[1]! * base.height)));
        const { registration: _registration, drawnOn: _drawnOn, ...kept } = meta.assets[limb.id] ?? { name: limb.id, status: 'pending' as const };
        meta.assets[limb.id] = kept;
        continue;
      }
      order.set(limb.id, limb.z ?? 1);
      const edit = await readRaster(stagePath(config, target.target, 'cut', limb.id));
      let fit: ReturnType<typeof register>;
      try {
        fit = register(marked!, edit);
      } catch {
        throw new Error(`${limb.id}: the edit does not show the body in the marker colour. The existing finals are kept. Redo it, or remove "draw" to take the limb from the approved art.`);
      }
      if (fit.iou < 0.8) warnings.push(`${limb.id}: the body in this edit does not match the approved body (overlap ${fit.iou.toFixed(2)}). The limb may have the wrong size or place: redo it.`);
      const raster = limbPixels(resampleEdit(edit, fit, map, width, height), marker!, body, target.diffThreshold, order.get(limb.id)! < 0);
      rasters.set(limb.id, raster);
      meta.assets[limb.id] = { ...meta.assets[limb.id]!, registration: { iou: Number(fit.iou.toFixed(3)), scale: Number(fit.scale.toFixed(4)), coverage: 0 } };
      if (meta.assets[limb.id]!.drawnOn && meta.assets[limb.id]!.drawnOn !== fileSha(stagePath(config, target.target, 'cut', 'body'))) warnings.push(`${limb.id}: drawn on an older body; redo it.`);
    }
    // A drawn limb shows where it covered the body, so no shade of it stays there.
    const drawnLimbs = target.limbs.filter((limb) => limb.draw || limb.mirror).map((limb) => rasters.get(limb.id)!);
    if (drawnLimbs.length > 0 && !redrawn) rasters.set('body', lockBody(approved, bodyOnFinal, { redrawn, covered: coveredBy(drawnLimbs) }).raster);
    const blank = target.limbs.filter((limb) => !alphaBounds(rasters.get(limb.id)!, 0));
    if (blank.length > 0) throw new Error(`the edit of ${blank.map((limb) => limb.id).join(', ')} shows no new part. The existing finals are kept. Run \`ukiyo redo ${target.target} ${blank[0]!.id}\` and gen again.`);
    const baseSha = fileSha(stagePath(config, baseName, 'cut', baseAsset));
    if (meta.drawnFrom && baseSha && meta.drawnFrom !== baseSha) warnings.push(`${target.base} changed after the body was drawn; run \`ukiyo gen --force ${target.target}\`.`);

    // Joints, on the final canvas.
    const finalBody = rasters.get('body')!;
    const bodyBox = alphaBounds(finalBody)!;
    const onCanvas = ([x, y]: readonly [number, number]): [number, number] => [x * base.width + margin, y * base.height + margin];
    const bend: BendLine | null = target.bend ? { from: onCanvas(target.bend.from), to: onCanvas(target.bend.to) } : null;
    const parts: PuppetPart[] = [{ id: 'body', raster: finalBody, z: 0, joint: target.pivot ? onCanvas(target.pivot) : [bodyBox.x + bodyBox.width / 2, bodyBox.y + bodyBox.height] }];
    for (const limb of target.limbs) {
      const raster = rasters.get(limb.id)!;
      const found = estimateJoint(raster, rasters.get(limb.parent ?? 'body')!)!;
      // A limb in front of its parent has no root. When it lies over the parent, it turns about the middle of that overlap.
      const front = order.get(limb.id)! >= (limb.parent ? order.get(limb.parent)! : 0);
      const contactJoint = front && found.overlap >= 0.05 ? undefined : cutJoints.get(limb.id);
      const joint: [number, number] = limb.joint ? [limb.joint[0] * base.width + margin, limb.joint[1] * base.height + margin] : (contactJoint ?? found.joint);
      const on = limb.parent ?? 'the body';
      if (!floats.has(limb.id) && found.overlap < 0.05) warnings.push(`${limb.id}: ${found.overlap === 0 ? 'does not touch' : 'hardly overlaps'} ${on}, so a gap can show at the joint. Redo it, or set "floating": true.`);
      if (!floats.has(limb.id) && !limb.joint && limb.draw && found.overlap > 0.85) warnings.push(`${limb.id}: lies almost fully over ${on}, so its joint is a guess. Set "joint".`);
      parts.push({ id: limb.id, raster, z: order.get(limb.id)!, joint, ...(limb.parent ? { parent: limb.parent } : {}) });
    }

    const registeredDir = path.join(targetDir(config, target.target), 'registered');
    fs.mkdirSync(registeredDir, { recursive: true });
    // Approved, rest pose, and every limb turned 25 degrees each way, with the bending end at 60.
    const bent = (degrees: number) => (bend ? parts.map((part) => (part.id === 'body' ? { ...part, raster: bendRaster(part.raster, bend, degrees) } : part)) : parts);
    const panels = [approved, posePuppet(parts, 0), posePuppet(bent(-60), -25), posePuppet(bent(60), 25)];
    await sharp({ create: { width: width * panels.length, height, channels: 4, background: '#8a8f98' } })
      .composite(await Promise.all(panels.map(async (panel, i) => ({ input: await toSharp(panel).png().toBuffer(), left: i * width, top: 0 }))))
      .png()
      .toFile(path.join(registeredDir, 'joints.png'));

    // A face is its limb with the px that the face edit changed on it.
    const faceOf = new Map(target.faces.map((face) => [face.id, face.limb]));
    for (const face of target.faces) {
      const limb = parts.find((part) => part.id === face.limb)!;
      const edit = await readRaster(stagePath(config, target.target, 'cut', face.id));
      const fit = registerBody(character, edit);
      if (fit.iou < 0.9) warnings.push(`${face.id}: the character in this edit does not match the approved one (overlap ${fit.iou.toFixed(2)}). Redo it.`);
      const { raster, changed: share } = faceOn(limb.raster, resampleEdit(edit, fit, map, width, height));
      if (share < 0.001) warnings.push(`${face.id}: the edit changed nothing on ${face.limb}. Redo it.`);
      if (share > 0.35) warnings.push(`${face.id}: the edit changed ${Math.round(share * 100)}% of ${face.limb}, so it is a new drawing. Redo it.`);
      parts.push({ ...limb, id: face.id, raster });
      meta.assets[face.id] = { ...meta.assets[face.id]!, registration: { iou: Number(fit.iou.toFixed(3)), scale: Number(fit.scale.toFixed(4)), coverage: Number(share.toFixed(3)) } };
    }

    // Every output is cropped to its art and padded to the declared aspect.
    const declared = declaredAspect(config, target);
    const bodyFrame = frameNameOf(`${target.target}/body`);
    const kindAnchor = config.kinds[target.kind]?.anchor ?? 'bottom-center';
    const anchorPoint = anchorFraction(kindAnchor);
    const placed = { x: 0, y: 0, width: 0, height: 0 };
    const pivot = basePivot(byName.get(baseName)!, baseAsset, { x: 0, y: 0, width: base.width, height: base.height });
    const iso = readMeta(config, byName.get(baseName)!).assets[baseAsset]?.iso;
    /** The pivot of every part: the pivot of the base on isometric art, else the body's anchor point. */
    const pivotAt = () => (pivot ? { x: margin + pivot.x * base.width, y: margin + pivot.y * base.height } : { x: placed.x + anchorPoint.x * placed.width, y: placed.y + anchorPoint.y * placed.height });
    const limbIds = target.limbs.map((limb) => limb.id);
    const animations = Object.fromEntries(Object.entries(target.animations).map(([name, clip]) => [name, typeof clip === 'string' ? presetClip(clip, limbIds, bodyBox.height, target.bend?.id) : clip]));
    for (const part of parts) {
      const isBody = part.id === 'body';
      const bounds = alphaBounds(part.raster, 0)!;
      const left = Math.max(0, bounds.x - 2);
      const top = Math.max(0, bounds.y - 2);
      const w = Math.min(width, bounds.x + bounds.width + 2) - left;
      const h = Math.min(height, bounds.y + bounds.height + 2) - top;
      const pad = declared ? aspectPad(w, h, declared.ratio, isBody ? kindAnchor : 'center') : { width: w, height: h, dx: 0, dy: 0 };
      const file = stagePath(config, target.target, 'final', part.id);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      await sharp({ create: { width: pad.width, height: pad.height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
        .composite([{ input: await toSharp(part.raster).extract({ left, top, width: w, height: h }).png().toBuffer(), left: pad.dx, top: pad.dy }])
        .png()
        .toFile(file);
      const x = left - pad.dx;
      const y = top - pad.dy;
      if (isBody) Object.assign(placed, { x, y, width: pad.width, height: pad.height });
      const limb = target.limbs.find((l) => l.id === (faceOf.get(part.id) ?? part.id));
      if (limb?.material && !config.rig?.materials[limb.material]) warnings.push(`${limb.id}: material "${limb.material}" is not in rig.materials`);
      const motion = partRig(limb?.material, limb?.motion);
      meta.assets[part.id] = {
        ...meta.assets[part.id]!,
        width: pad.width,
        height: pad.height,
        content: { x: pad.dx, y: pad.dy, width: w, height: h },
        // All parts have one pivot, so tools that stack frames by pivot line them up.
        anchor: { x: (pivotAt().x - x) / pad.width, y: (pivotAt().y - y) / pad.height },
        iso,
        part: {
          base: bodyFrame,
          baseWidth: placed.width,
          baseHeight: placed.height,
          x: x - placed.x,
          y: y - placed.y,
          joint: { x: part.joint[0] - x, y: part.joint[1] - y },
          z: part.z,
          role: isBody ? 'plate' : 'piece',
          ...(isBody && target.bend && bend ? { bend: { id: target.bend.id, from: { x: bend.from[0] - x, y: bend.from[1] - y }, to: { x: bend.to[0] - x, y: bend.to[1] - y }, lagMs: target.bend.lagMs } } : {}),
          ...(isBody ? { animations } : limb?.planted ? {} : { parent: limb?.parent ?? 'body' }),
          ...(faceOf.has(part.id) ? { face: faceOf.get(part.id)! } : {}),
          ...(motion ? { rig: motion } : {}),
        },
      };
    }
    if (target.turn) turnOf(target, meta);
    if (marker) meta.marker = marker;
    meta.warnings = [...meta.warnings.filter((w) => !w.startsWith('puppet ')), ...warnings.map((w) => `puppet ${w}`)];
    for (const warning of warnings) emit({ type: 'warn', step: 'final', target: target.target, message: warning });
  };

  return { puppetCanvas, writeOnBackground, puppetMarker, puppetBody, finalizePuppet };
}
