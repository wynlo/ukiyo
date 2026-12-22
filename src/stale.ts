/**
 * Atlas frames that no longer match their finals (`ukiyo stale`): a final
 * was exported again, but nobody ran `ukiyo pack`, so the game still draws the
 * old frame.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { ResolvedConfig } from './config.js';
import { assetNames, frameName, type Manifest } from './manifest.js';
import { stagePath } from './meta.js';
import { pngSize } from './ops/aspect.js';
import { shipScaleOf, shipSide } from './ops/pack.js';

export type StaleFrame = {
  atlas: string;
  frame: string;
  target: string;
  asset: string;
  /** `size`: the final has another size than the frame. `newer`: the final file is newer than the atlas (a hint only: a git checkout sets new file times). */
  reason: 'size' | 'newer';
  shipped: { w: number; h: number };
  final: { w: number; h: number };
};

/** Every shipped frame whose current final differs in size from it, or is newer than its atlas. */
export function staleFrames(config: ResolvedConfig, manifest: Manifest): StaleFrame[] {
  if (!fs.existsSync(config.atlasDir)) return [];
  const finals = new Map<string, { target: string; asset: string; file: string }>();
  for (const target of manifest) {
    for (const name of assetNames(target)) {
      const frame = frameName(target, name);
      finals.set(frame, { target: target.target, asset: name, file: stagePath(config, target.target, 'final', name) });
    }
  }
  const out: StaleFrame[] = [];
  for (const file of fs.readdirSync(config.atlasDir).filter((name) => name.endsWith('.json')).sort()) {
    const json = path.join(config.atlasDir, file);
    let doc: { frames?: Record<string, { sourceSize?: { w: number; h: number }; frame?: { w: number; h: number }; part?: unknown }>; meta?: { group?: string } };
    try {
      doc = JSON.parse(fs.readFileSync(json, 'utf8'));
    } catch {
      continue;
    }
    const packedAt = fs.statSync(json).mtimeMs;
    // Under `atlas.shipScale` an atlas holds the finals resampled from the group's scale. The expected
    // scale comes from the config and not from the atlas, so an atlas packed at an old scale is reported.
    // The file of a texture or a tileset has the name of its target, so it records its group.
    const group = doc.meta?.group ?? file.slice(0, -'.json'.length);
    const { groupScale, shipScale } = shipScaleOf(config.atlas, group);
    const factor = shipScale / groupScale;
    for (const [frame, data] of Object.entries(doc.frames ?? {})) {
      const final = finals.get(frame);
      if (!final || !fs.existsSync(final.file)) continue;
      const shipped = data.sourceSize ?? { w: data.frame?.w ?? 0, h: data.frame?.h ?? 0 };
      const made = pngSize(final.file);
      if (!made) continue;
      const size = factor === 1 ? { w: made.width, h: made.height } : { w: shipSide(made.width, factor), h: shipSide(made.height, factor) };
      const atlas = file.slice(0, -'.json'.length);
      // A split part is resampled on its base's px grid (`resampleInputs`), so each side may round 1 px apart.
      const slack = factor !== 1 && data.part ? 1 : 0;
      if (Math.abs(size.w - shipped.w) > slack || Math.abs(size.h - shipped.h) > slack) out.push({ atlas, frame, target: final.target, asset: final.asset, reason: 'size', shipped, final: size });
      else if (fs.statSync(final.file).mtimeMs > packedAt + 1000) out.push({ atlas, frame, target: final.target, asset: final.asset, reason: 'newer', shipped, final: size });
    }
  }
  return out;
}
