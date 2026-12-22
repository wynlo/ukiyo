import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { assetNames, isRoom, type Target } from '../manifest.js';
import { rawPath, readMeta, stagePath, targetDir, writeMeta } from '../meta.js';
import { coerceCount, detectComponents, dropEdgeRegions, type Component } from '../ops/autocrop.js';
import { cutout, type UnmixOptions } from '../ops/cutout.js';
import { colorDistance, estimateBackground, parseHex, readRaster, writePng, type Raster } from '../ops/raster.js';
import { fileSha, protectApproved } from '../approved.js';
import type { Core } from './core.js';

export type CutSteps = ReturnType<typeof createCutSteps>;

/** `ukiyo cut`. */
export function createCutSteps(core: Core) {
  const { config, emit, pick } = core;

  // ---- cut -------------------------------------------------------------------------

  const cutOne = async (source: string, out: string, box?: { x: number; y: number; width: number; height: number }, threshold = config.cutout.threshold, chroma?: string, unmix: UnmixOptions | undefined = config.cutout.unmix) => {
    let raster = await readRaster(source);
    if (box) {
      const pad = 6;
      const left = Math.max(0, box.x - pad);
      const top = Math.max(0, box.y - pad);
      const width = Math.min(raster.width - left, box.width + pad * 2);
      const height = Math.min(raster.height - top, box.height + pad * 2);
      const buffer = await sharp(raster.data, { raw: { width: raster.width, height: raster.height, channels: 4 } })
        .extract({ left, top, width, height })
        .png()
        .toBuffer();
      raster = await readRaster(buffer);
    }
    const mode = chroma ? 'chroma' : config.cutout.mode;
    const background = chroma ? parseHex(chroma) : config.cutout.mode === 'chroma' ? parseHex(config.cutout.chroma) : parseHex(config.styleGuide.canvas.backgroundColor);
    const outline = config.styleGuide.linework.outlineColor;
    const ink = /^#[0-9a-f]{6}$/i.test(outline) ? parseHex(outline) : undefined;
    const result = cutout(raster, { mode, background, ink, threshold, feather: config.cutout.feather, despill: config.cutout.despill, unmix });
    // The box is padded, so the sprite never reaches the crop edge. Art that does is a neighbour reaching into the box.
    if (box) dropEdgeRegions(result.raster);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    await writePng(result.raster, out);
  };

  /** Cuts generated edits from frames/. An edit newer than its cut is cut again. Returns the number of cuts written. */
  const cutEdits = async (target: Target, ids: string[], force: boolean): Promise<number> => {
    let count = 0;
    for (const id of ids) {
      const frameFile = path.join(targetDir(config, target.target), 'frames', `${id}.png`);
      const out = stagePath(config, target.target, 'cut', id);
      const stale = fs.existsSync(out) && fs.existsSync(frameFile) && fs.statSync(frameFile).mtimeMs > fs.statSync(out).mtimeMs;
      if (!fs.existsSync(frameFile) || (fs.existsSync(out) && !force && !stale)) continue;
      await cutOne(frameFile, out, undefined, target.cutout?.threshold, target.background, target.cutout?.unmix ?? config.cutout.unmix);
      count += 1;
    }
    return count;
  };

  /**
   * The background of an edit. It may come back on the style background
   * instead of the target's chroma colour: `chroma` is set when it has that colour.
   */
  const editBackground = async (target: Target, frame: Raster) => {
    const seen = estimateBackground(frame);
    const own = target.background ? parseHex(target.background) : undefined;
    const onChroma = own && colorDistance(seen.r, seen.g, seen.b, own.r, own.g, own.b) < 60;
    return { seen, chroma: onChroma ? target.background : undefined };
  };

  const cut = async (names?: string[], force = false) => {
    for (const target of pick(names)) {
      protectApproved(config, target);
      const raw = rawPath(config, target.target);
      if (target.compose === 'tileset') {
        // Only the edge of a side view has a background.
        const count = target.view === 'side' ? await cutEdits(target, ['edge'], force) : 0;
        emit({ type: count > 0 ? 'done' : 'skip', step: 'cut', target: target.target, message: count > 0 ? 'edge' : 'nothing to cut' });
        continue;
      }
      if (target.compose === 'iso-wall') {
        emit({ type: 'skip', step: 'cut', target: target.target, message: 'nothing to cut' });
        continue;
      }
      if (target.compose === 'split' || target.compose === 'puppet') {
        // Only the generated edits are cut; `final` cuts the pieces from the base by mask, and the limbs from their edits.
        const count = await cutEdits(target, target.compose === 'puppet' ? assetNames(target) : [...(target.plate ? ['plate'] : []), ...target.add.map((entry) => entry.id)], force);
        emit({ type: count > 0 ? 'done' : 'skip', step: 'cut', target: target.target, message: count > 0 ? `${count} edit${count === 1 ? '' : 's'}` : 'nothing to cut' });
        continue;
      }
      const outputs = assetNames(target);
      if (target.compose === 'layer') {
        const count = await cutEdits(target, outputs, force);
        emit({ type: count > 0 ? 'done' : 'skip', step: 'cut', target: target.target, message: count > 0 ? `${count} layer${count === 1 ? '' : 's'}` : 'nothing to cut' });
        continue;
      }
      /** The image an asset is cut from: its own edit, else the target's raw image. */
      const frameOf = (name: string) => path.join(targetDir(config, target.target), 'frames', `${name}.png`);
      const sourceOf = (name: string) => (fs.existsSync(frameOf(name)) ? frameOf(name) : raw);
      const known = readMeta(config, target).assets;
      // Only these are cut: the cut is missing, or its source is another image than the one it was cut from.
      const due = new Set(outputs.filter((name) => {
        const out = stagePath(config, target.target, 'cut', name);
        if (force || !fs.existsSync(out)) return true;
        const source = sourceOf(name);
        if (!fs.existsSync(source)) return false;
        const from = known[name]?.cutFrom;
        return from ? from !== fileSha(source) : fs.statSync(source).mtimeMs > fs.statSync(out).mtimeMs;
      }));
      if (due.size === 0) {
        emit({ type: 'skip', step: 'cut', target: target.target, message: 'cut/ complete' });
        continue;
      }
      if (!fs.existsSync(raw)) {
        emit({ type: 'skip', step: 'cut', target: target.target, message: 'raw.png missing' });
        continue;
      }
      emit({ type: 'start', step: 'cut', target: target.target });
      const meta = readMeta(config, target);
      meta.warnings = [];
      try {
        const source = sourceOf(target.target);
        if (target.compose === 'backdrop' && !isRoom(target) && config.cutout.mode === 'ink') {
          // Line art on paper: the paper goes, the drawing stays at full size.
          await cutOne(source, stagePath(config, target.target, 'cut', target.target));
        } else if ((target.compose === 'backdrop' && !isRoom(target)) || target.compose === 'texture') {
          const out = stagePath(config, target.target, 'cut', target.target);
          fs.mkdirSync(path.dirname(out), { recursive: true });
          await sharp(source).png().toFile(out);
        } else if (target.compose === 'single' || isRoom(target)) {
          const background = source === raw ? target.background : (await editBackground(target, await readRaster(source))).chroma;
          await cutOne(source, stagePath(config, target.target, 'cut', target.target), undefined, target.cutout?.threshold, background, target.cutout?.unmix ?? config.cutout.unmix);
        } else {
          const raster = await readRaster(raw);
          const background = target.background ? parseHex(target.background) : config.cutout.mode === 'chroma' ? parseHex(config.cutout.chroma) : undefined;
          const detected = detectComponents(raster, {
            threshold: config.cutout.detectThreshold,
            minArea: target.cutout?.minArea ?? config.cutout.minArea,
            mergeGap: target.cutout?.mergeGap ?? config.cutout.mergeGap,
            background,
          });
          let expected = outputs.length;
          // A parts sheet may leave out trailing optional parts (a tail). Then
          // the detected pieces are the leading names, and nothing is split.
          let present = outputs;
          if (target.compose === 'parts' && detected.boxes.length < outputs.length) {
            let optionalTail = 0;
            for (let i = target.parts.length - 1; i >= 0 && target.parts[i]!.required === false; i -= 1) optionalTail += 1;
            const missing = outputs.length - detected.boxes.length;
            if (missing <= optionalTail) {
              present = outputs.slice(0, detected.boxes.length);
              expected = present.length;
              const note = `Optional part${missing === 1 ? '' : 's'} not drawn: ${outputs.slice(present.length).join(', ')}.`;
              meta.warnings.push(note);
              emit({ type: 'warn', step: 'cut', target: target.target, message: note });
            }
          }
          const { boxes, warning } = coerceCount(detected.boxes, expected, detected.mask, raster.width);
          meta.detected = detected.boxes.length;
          meta.expected = expected;
          if (warning) {
            meta.warnings.push(warning);
            emit({ type: 'warn', step: 'cut', target: target.target, message: warning });
          }
          for (const name of outputs) {
            if (!present.includes(name)) {
              meta.assets[name] = { ...meta.assets[name]!, sourceBox: undefined, missing: true };
              // Drop anything an earlier cut left behind for this part.
              for (const stage of ['cut', 'final'] as const) {
                const stale = stagePath(config, target.target, stage, name);
                if (fs.existsSync(stale)) fs.rmSync(stale);
              }
            }
          }
          for (let i = 0; i < present.length; i += 1) {
            const name = present[i]!;
            if (!due.has(name)) continue;
            const frameFile = frameOf(name);
            const box = boxes[i]!;
            if (fs.existsSync(frameFile)) {
              // A per-frame edit replaces the slice from the sheet.
              const frame = await readRaster(frameFile);
              const { seen, chroma } = await editBackground(target, frame);
              // An edit of one sheet asset often comes back as the whole sheet. Cut only this asset's slot.
              const found = detectComponents(frame, { threshold: config.cutout.detectThreshold, minArea: target.cutout?.minArea ?? config.cutout.minArea, mergeGap: target.cutout?.mergeGap ?? config.cutout.mergeGap, background: chroma ? parseHex(chroma) : seen }).boxes;
              const largest = Math.max(0, ...found.map((b) => b.area));
              const sprites = found.filter((b) => b.area >= largest * 0.3);
              let slot: Component | undefined;
              if (sprites.length === present.length && present.length > 1) {
                slot = sprites[i]!;
                const note = `${name}: the edit came back as a sheet of ${present.length}; cut slot ${i + 1}.`;
                meta.warnings.push(note);
                emit({ type: 'warn', step: 'cut', target: target.target, message: note });
              } else if (sprites.length > 1) {
                throw new Error(`frames/${name}.png holds ${sprites.length} sprites, not 1 or the sheet's ${present.length}. Redo the edit; cut/${name}.png is unchanged.`);
              }
              await cutOne(frameFile, stagePath(config, target.target, 'cut', name), slot, target.cutout?.threshold, chroma, target.cutout?.unmix ?? config.cutout.unmix);
              meta.assets[name] = { ...meta.assets[name]!, sourceBox: undefined };
            } else {
              await cutOne(raw, stagePath(config, target.target, 'cut', name), box, target.cutout?.threshold, target.background, target.cutout?.unmix ?? config.cutout.unmix);
              meta.assets[name] = { ...meta.assets[name]!, sourceBox: box };
            }
          }
        }
        for (const name of due) if (!meta.assets[name]?.missing) meta.assets[name] = { ...meta.assets[name]!, cutFrom: fileSha(sourceOf(name)) ?? undefined };
        writeMeta(config, meta);
        emit({ type: 'done', step: 'cut', target: target.target, message: due.size === outputs.length ? `${outputs.length} asset${outputs.length === 1 ? '' : 's'}` : `${due.size} of ${outputs.length} assets` });
      } catch (error) {
        emit({ type: 'error', step: 'cut', target: target.target, message: error instanceof Error ? error.message : String(error) });
      }
    }
  };

  return { cutEdits, cut };
}
