/**
 * Atlas frames that no longer match their finals (`ukiyo stale`): a final
 * was exported again, but nobody ran `ukiyo pack`, so the game still draws the
 * old frame.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { ResolvedConfig } from './config.js';
import { assetNames, type Manifest } from './manifest.js';
import { stagePath } from './meta.js';
import { shipScaleOf, shipSide } from './ops/pack.js';

export type StaleFrame = {
  atlas: string;
  frame: string;
  target: string;
  /** `size`: the final has another size than the frame. `newer`: the final file is newer than the atlas (a hint only: a git checkout sets new file times). */
  reason: 'size' | 'newer';
  shipped: { w: number; h: number };
  final: { w: number; h: number };
};

/** Width and height from a PNG header, without decoding the image. */
export function pngSize(file: string): { w: number; h: number } | null {
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(24);
    if (fs.readSync(fd, head, 0, 24, 0) < 24 || head.readUInt32BE(12) !== 0x49484452) return null;
    return { w: head.readUInt32BE(16), h: head.readUInt32BE(20) };
  } finally {
    fs.closeSync(fd);
  }
}

/** Every shipped frame whose current final differs in size from it, or is newer than its atlas. */
export function staleFrames(config: ResolvedConfig, manifest: Manifest): StaleFrame[] {
  if (!fs.existsSync(config.atlasDir)) return [];
  const finals = new Map<string, { target: string; file: string }>();
  for (const target of manifest) {
    for (const name of assetNames(target)) {
      const frame = target.compose === 'single' || target.compose === 'backdrop' ? target.target : `${target.target}/${name}`;
      finals.set(frame, { target: target.target, file: stagePath(config, target.target, 'final', name) });
    }
  }
  const out: StaleFrame[] = [];
  for (const file of fs.readdirSync(config.atlasDir).filter((name) => name.endsWith('.json')).sort()) {
    const json = path.join(config.atlasDir, file);
    let doc: { frames?: Record<string, { sourceSize?: { w: number; h: number }; frame?: { w: number; h: number }; part?: unknown }> };
    try {
      doc = JSON.parse(fs.readFileSync(json, 'utf8'));
    } catch {
      continue;
    }
    const packedAt = fs.statSync(json).mtimeMs;
    // Under `atlas.shipScale` an atlas holds the finals resampled from the group's scale. The expected
    // scale comes from the config and not from the atlas, so an atlas packed at an old scale is reported.
    const group = file.slice(0, -'.json'.length);
    const { groupScale, shipScale } = shipScaleOf(config.atlas, group);
    const factor = shipScale / groupScale;
    for (const [frame, data] of Object.entries(doc.frames ?? {})) {
      const final = finals.get(frame);
      if (!final || !fs.existsSync(final.file)) continue;
      const shipped = data.sourceSize ?? { w: data.frame?.w ?? 0, h: data.frame?.h ?? 0 };
      const made = pngSize(final.file);
      if (!made) continue;
      const size = factor === 1 ? made : { w: shipSide(made.w, factor), h: shipSide(made.h, factor) };
      const atlas = file.slice(0, -'.json'.length);
      // A split part is resampled on its base's px grid (`resampleInputs`), so each side may round 1 px apart.
      const slack = factor !== 1 && data.part ? 1 : 0;
      if (Math.abs(size.w - shipped.w) > slack || Math.abs(size.h - shipped.h) > slack) out.push({ atlas, frame, target: final.target, reason: 'size', shipped, final: size });
      else if (fs.statSync(final.file).mtimeMs > packedAt + 1000) out.push({ atlas, frame, target: final.target, reason: 'newer', shipped, final: size });
    }
  }
  return out;
}
