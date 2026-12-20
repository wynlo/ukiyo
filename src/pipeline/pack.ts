import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { assetNames, drawnFloor, frameName, splitRef, type PuppetTarget, type SplitTarget, type Target } from '../manifest.js';
import { blockingGate, readMeta, stagePath, targetDir, type AssetMeta } from '../meta.js';
import { packAtlas, resampleInputs, shippedFrames, shipScaleOf, type PackInput } from '../ops/pack.js';
import { declaredAspect, matchesAspect, pngSize } from '../ops/aspect.js';
import { contactSheet, type SheetEntry } from '../ops/sheet.js';
import { approvedOf, approvedPath, fileSha, protectApproved } from '../approved.js';
import { sizeReport } from '../size.js';
import type { Core } from './core.js';
import type { LightsSteps } from './lights.js';

export type PackSteps = ReturnType<typeof createPackSteps>;

/** `ukiyo sheet` and `ukiyo pack`. */
export function createPackSteps(core: Core, lights: LightsSteps) {
  const { config, emit, manifest, pick, byName, groupOf, settle, anchorFor } = core;
  const { frameLights } = lights;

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

  const pack = async (groups?: string[], allowPending = false, allowPendingPlans = false, allowDrop = false) => {
    const grouped = new Map<string, Target[]>();
    for (const target of manifest) {
      const group = groupOf(target);
      if (groups && groups.length > 0 && !groups.includes(group)) continue;
      grouped.set(group, [...(grouped.get(group) ?? []), target]);
    }
    const results: { group: string; png: string; frames: number; skipped: string[] }[] = [];
    for (const [group, targets] of grouped) {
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
      const oldScale: string[] = [];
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
          const lights = source.from === 'approved' && (target.compose === 'split' || target.lights?.[name]?.locked) ? source.fields.lights : frameLights(target, name, meta) ?? (source.from === 'approved' ? source.fields.lights : undefined);
          inputs.push({ name: frame, file, width: m.width ?? 0, height: m.height ?? 0, anchor: asset.anchor ?? anchorFor(target), tint: asset.tint, content, part: asset.part, ...(lights?.length ? { lights } : {}), ...(asset.detail !== undefined && asset.detail < 1 ? { detail: asset.detail } : {}), ...(asset.sourceScale !== undefined ? { source: Math.floor(Math.max(m.width ?? 0, m.height ?? 0) * asset.sourceScale) } : {}) });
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
          results.push({ group, png: dir, frames: inputs.length, skipped });
          emit({ type: 'done', step: 'pack', target: group, message: `${inputs.length} files in ${path.relative(config.root, dir)}${skipped.length ? `; skipped ${skipped.length}` : ''}` });
        } else {
          // `atlas.shipScale`: a group at the master scale ships resampled to it. The finals stay at the master scale.
          const tmp = shipScale !== groupScale ? fs.mkdtempSync(path.join(os.tmpdir(), `ukiyo-ship-${group}-`)) : null;
          let result: Awaited<ReturnType<typeof packAtlas>>;
          try {
            const shipped = tmp ? await resampleInputs(inputs, shipScale / groupScale, tmp, (frame) => masterFile(frame, allowPending)) : inputs;
            result = await packAtlas(group, shipped, config.atlasDir, { padding: config.atlas.padding, maxSize: config.atlas.maxSize, scale: shipScale, masterScale: groupScale, quantize: config.atlas.quantize, quality: config.atlas.quality, pot: config.atlas.pot });
          } finally {
            if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
          }
          results.push({ group, png: result.png, frames: result.frames.length, skipped: [...skipped, ...result.skipped.map((s) => `${s} (overflow)`)] });
          emit({ type: 'done', step: 'pack', target: group, message: `${result.frames.length} frames, ${result.width}x${result.height}${skipped.length ? `; skipped ${skipped.length}` : ''}` });
        }
        for (const s of skipped) emit({ type: 'warn', step: 'pack', target: group, message: `skipped ${s}` });
      } catch (error) {
        emit({ type: 'error', step: 'pack', target: group, message: error instanceof Error ? error.message : String(error) });
      }
    }
    return results;
  };

  return { sheet, pack };
}
