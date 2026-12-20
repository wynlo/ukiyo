import fs from 'node:fs';
import path from 'node:path';
import type { ResolvedConfig } from '../config.js';
import { assetNames, type Manifest, type Target } from '../manifest.js';
import { readMeta, stagePath, type PartMeta } from '../meta.js';
import type { MotionPart, MotionScene, MotionView } from './pose.js';

/** The frames of one view: where each one's art is. */
export type SceneArt<T> = { scene: MotionScene; art: { view: Record<string, T>; side: Record<string, T> } };

/** The target of the side view. `turn.side` is the frame name of its body. */
const sideName = (view: MotionView): string | undefined => view.turn?.side.split('/')[0];

type Placed<T> = { id: string; width: number; height: number; part: PartMeta; art: T };

/** The id of the base art, for a split with no plate of its own. */
const BASE = '@base';

/** Targets that are drawn from more than one frame. */
export function isMultipart(target: Target): boolean {
  return target.compose === 'puppet' || target.compose === 'split' || (target.compose === 'parts' && Boolean(target.rig));
}

function viewOf<T>(frames: Placed<T>[], base: (name: string) => T | undefined): { view: MotionView; art: Record<string, T> } | undefined {
  const first = frames[0]?.part;
  if (!first) return undefined;
  const art: Record<string, T> = Object.fromEntries(frames.map((frame) => [frame.id, frame.art]));
  const parts: MotionPart[] = frames.map(({ id, width, height, part }) => ({
    id, width, height, x: part.x, y: part.y, joint: part.joint, z: part.z, role: part.role, parent: part.parent, face: part.face, bend: part.bend, rest: part.rig?.rest,
  }));
  const plate = frames.find((frame) => frame.part.role === 'plate');
  if (!plate) {
    // The pieces move over the base's own art.
    const under = base(first.base);
    if (under === undefined) return undefined;
    art[BASE] = under;
    parts.unshift({ id: BASE, width: first.baseWidth, height: first.baseHeight, x: 0, y: 0, joint: { x: first.baseWidth / 2, y: first.baseHeight }, z: 0, role: 'plate' });
  }
  return { view: { root: plate?.id ?? BASE, parts, clips: plate?.part.animations ?? {}, turn: plate?.part.turn }, art };
}

/** The final PNGs of a multipart target. Nothing when they are not complete, or the target has one frame only. */
export function finalScene(config: ResolvedConfig, manifest: Manifest, target: Target): SceneArt<string> | undefined {
  const load = (from: Target) => {
    const meta = readMeta(config, from);
    const frames: Placed<string>[] = [];
    for (const id of assetNames(from)) {
      const asset = meta.assets[id];
      const art = stagePath(config, from.target, 'final', id);
      if (!asset?.part || !asset.width || !asset.height) continue;
      // Without one of its frames the art would look wrong.
      if (!fs.existsSync(art)) return undefined;
      frames.push({ id, width: asset.width, height: asset.height, part: asset.part, art });
    }
    return viewOf(frames, () => {
      if (from.compose !== 'split') return undefined;
      const [name, asset] = from.base.split('/') as [string, string];
      const file = stagePath(config, name, 'final', asset);
      return fs.existsSync(file) ? file : undefined;
    });
  };
  if (!isMultipart(target)) return undefined;
  const front = load(target);
  if (!front) return undefined;
  const sideTarget = front.view.turn && manifest.find((t) => t.target === sideName(front.view));
  const side = sideTarget && load(sideTarget);
  return { scene: { view: front.view, ...(side ? { side: side.view } : {}) }, art: { view: front.art, side: side?.art ?? {} } };
}

/** The place of a frame in the atlas PNG. */
export type AtlasRect = { x: number; y: number; w: number; h: number };
type AtlasFrame = { frame: AtlasRect; part?: PartMeta };

/** The shipped frames of a target, from the atlas of its group. Nothing when they are not packed. */
export function packedScene(config: ResolvedConfig, target: Target): (SceneArt<AtlasRect> & { image: string }) | undefined {
  if (!isMultipart(target) || !fs.existsSync(config.atlasDir)) return undefined;
  for (const file of fs.readdirSync(config.atlasDir).filter((name) => name.endsWith('.json')).sort()) {
    let frames: Record<string, AtlasFrame>;
    try {
      frames = (JSON.parse(fs.readFileSync(path.join(config.atlasDir, file), 'utf8')) as { frames?: Record<string, AtlasFrame> }).frames ?? {};
    } catch {
      continue;
    }
    const load = (name: string) => {
      const placed: Placed<AtlasRect>[] = [];
      for (const [key, { frame, part }] of Object.entries(frames)) {
        if (key.startsWith(`${name}/`) && part) placed.push({ id: key.slice(name.length + 1), width: frame.w, height: frame.h, part, art: frame });
      }
      return viewOf(placed, (base) => frames[base]?.frame);
    };
    const front = load(target.target);
    if (!front) continue;
    const name = sideName(front.view);
    const side = name ? load(name) : undefined;
    return { scene: { view: front.view, ...(side ? { side: side.view } : {}) }, art: { view: front.art, side: side?.art ?? {} }, image: path.join(config.atlasDir, file.replace(/\.json$/, '.png')) };
  }
  return undefined;
}
