import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { assetNames, effectTakes, isRoom, type EffectTarget, type Target } from '../manifest.js';
import { rawPath, readMeta, stagePath, targetDir, writeMeta } from '../meta.js';
import { coerceCount, detectComponents, dropEdgeRegions, type Component } from '../ops/autocrop.js';
import { cutout, type UnmixOptions } from '../ops/cutout.js';
import { alignFrames, buildLoop, evenEnergy, fadeBorders, fadeOut, loopClosure, splitRow, countFrames, fadeBase } from '../ops/loop.js';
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

  /** A loop whose last step is larger than this many mean steps shows a jump. */
  const CLOSURE_LIMIT = 1.25;

  /**
   * The frames of an effect, from its images on black: every frame of every
   * image on one canvas, then the loop (or the clip that plays once) made
   * from them.
   */
  const cutEffect = async (target: EffectTarget, raw: string, force: boolean): Promise<void> => {
    const outputs = assetNames(target);
    const outs = outputs.map((name) => stagePath(config, target.target, 'cut', name));
    if (!fs.existsSync(raw)) {
      emit({ type: 'skip', step: 'cut', target: target.target, message: 'raw.png missing' });
      return;
    }
    const wanted = effectTakes(target);
    const images = [raw, ...Array.from({ length: wanted - 1 }, (_, i) => path.join(targetDir(config, target.target), 'frames', `take-${i + 2}.png`))].filter((file) => fs.existsSync(file));
    const cutFrom = images.map((file) => fileSha(file)).join('+');
    const meta = readMeta(config, target);
    if (!force && outs.every((file) => fs.existsSync(file)) && meta.effect?.cutFrom === cutFrom) {
      emit({ type: 'skip', step: 'cut', target: target.target, message: 'cut/ complete' });
      return;
    }
    emit({ type: 'start', step: 'cut', target: target.target });
    try {
      const source: Raster[] = [];
      const miscount: string[] = [];
      for (const file of images) {
        const { raster } = cutout(await readRaster(file), { mode: 'black', background: { r: 0, g: 0, b: 0 }, threshold: 0, feather: 0, despill: false });
        // The image can have another number of frames than the prompt asked for.
        // A count far from `frames` is a wrong count: a ring gives two marks for each frame.
        const counted = countFrames(raster);
        const drawn = counted !== null && Math.abs(counted - target.frames) <= 2 ? counted : target.frames;
        if (drawn !== target.frames) miscount.push(`${path.basename(file)} has ${drawn} frames, not ${target.frames}`);
        const cells = splitRow(raster, drawn);
        for (const cell of cells) fadeBorders(cell);
        source.push(...cells);
      }
      const aligned = alignFrames(source, target.anchor);
      // The base of the effect is on the lower edge of the canvas, and the glow under it ends there.
      if (target.anchor === 'bottom') for (const frame of aligned) fadeBase(frame);
      meta.warnings = [];
      const warn = (message: string) => {
        meta.warnings.push(message);
        emit({ type: 'warn', step: 'cut', target: target.target, message });
      };
      for (const message of miscount) emit({ type: 'log', message: `${target.target}: ${message}` });
      if (aligned.length < target.frames) throw new Error(`the image${images.length === 1 ? ' has' : 's have'} ${aligned.length} frames, and the clip needs ${target.frames}. Run \`ukiyo gen --force ${target.target}\`.`);
      let frames: Raster[];
      meta.effect = { cutFrom, sources: aligned.length };
      if (target.loop) {
        const loop = buildLoop(aligned, target.frames);
        frames = loop.frames;
        evenEnergy(frames);
        const closure = Math.round(loopClosure(frames, aligned) * 100) / 100;
        meta.effect = { ...meta.effect, start: loop.start, blended: loop.blended, closure };
        if (images.length >= wanted && wanted > 1 && loop.blended < 2) warn(`${aligned.length} frames for a loop of ${target.frames}: too few to mix its end into its start. Generate again if the image has fewer frames than the prompt asks for.`);
        if (images.length < wanted) warn(`${images.length} of ${wanted} images: the loop is made from ${aligned.length} frames and its end is not mixed into its start. Run \`ukiyo gen ${target.target}\` for the other image.`);
        if (closure > CLOSURE_LIMIT) warn(`the loop jumps: its largest step is ${closure} times the largest step between the frames of the image. Look at the proof, and generate again if it shows.`);
      } else {
        // More frames than the clip has: equal steps from the first to the last.
        frames = outputs.map((_, k) => aligned[Math.round((k * (aligned.length - 1)) / (outputs.length - 1))]!);
        fadeOut(frames);
      }
      fs.mkdirSync(path.dirname(outs[0]!), { recursive: true });
      for (let i = 0; i < outs.length; i += 1) await writePng(frames[i]!, outs[i]!);
      for (const name of outputs) meta.assets[name] = { ...meta.assets[name]!, sourceBox: undefined, cutFrom };
      writeMeta(config, meta);
      emit({ type: 'done', step: 'cut', target: target.target, message: `${outputs.length} frames from ${aligned.length}${meta.effect.closure !== undefined ? `, loop closure ${meta.effect.closure}` : ''}` });
    } catch (error) {
      emit({ type: 'error', step: 'cut', target: target.target, message: error instanceof Error ? error.message : String(error) });
    }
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
      if (target.compose === 'effect') {
        await cutEffect(target, raw, force);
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
