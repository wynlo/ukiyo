import fs from 'node:fs';
import path from 'node:path';
import type { ResolvedConfig } from './config.js';
import { assetNames, frameName, type Target } from './manifest.js';
import { declaredAspect, matchesAspect, pngSize } from './ops/aspect.js';
import type { IsoMeta } from './ops/iso.js';
import type { LightPoint } from './ops/lights.js';

export type ReviewStatus = 'pending' | 'approved' | 'rejected';

export type Box = { x: number; y: number; width: number; height: number };

/** What a reference image is for: `input` is the image being edited; `character` is the approved character to draw again; `guide` shows the angle of isometric art; the others are named in the prompt. */
export type ReferenceRole = 'input' | 'character' | 'guide' | 'style' | 'proportions' | 'family';
/** Where a reference came from (see `src/references.ts`). */
export type ReferenceSource = 'edit' | 'anchor' | 'request' | 'explicit' | 'first-target' | 'auto' | 'guide';

/** One image sent with a generation call, as recorded in meta.json. */
export type ReferenceRecord = {
  /** Position in the request. Image 1 is the input image of an edit. */
  n: number;
  /** `<target>/<asset>`, for a reference to an asset of the project. */
  id?: string;
  /** Path relative to ukiyo.json. */
  path: string;
  role: ReferenceRole;
  source: ReferenceSource;
  /** Review status of the asset when it was sent. */
  status?: ReviewStatus;
  /** First 16 hex digits of the file's SHA-256 when it was sent. */
  sha256: string;
};

export type AssetMeta = {
  name: string;
  /** Detected box on raw.png, when cut from a sheet or strip. */
  sourceBox?: Box;
  /** Final size in atlas px. */
  width?: number;
  height?: number;
  /**
   * Where the art sits in the final PNG, in final px. It differs from the
   * full PNG when `final` padded the asset to its declared aspect ratio.
   */
  content?: Box;
  /** Pivot as a fraction of the final frame. */
  anchor?: { x: number; y: number };
  /** Water regions in final px (`rig.water`). `fill` is the share of each box that is water. */
  water?: { x: number; y: number; width: number; height: number; fill: number }[];
  /** Isometric art: its footprint and direction. Written to the atlas frame. */
  iso?: IsoMeta;
  /** Isometric art: the grid settings that the final was made with (`isoKey` in `view.ts`). */
  isoKey?: string;
  status: ReviewStatus;
  note?: string;
  reviewedAt?: string;
  /** An optional part the sheet did not include. Never packed, never pending. */
  missing?: boolean;
  /** Runtime tint channel, when the asset is tint-ready. */
  tint?: string;
  /** The share of the final's pixels its source fills, when `final` enlarged the source (`fitTo`). */
  detail?: number;
  /**
   * The source px per final px, not capped at 1 (`fitTo`). Over 1, the final
   * could be that many times larger and stay sharp. `pack` writes it to the
   * frame as `source`, the most px the frame can have on its longest side.
   */
  sourceScale?: number;
  /** Textures: how much the worst join shows. About 1 is the texture's own variation (`ops/texture.ts`). */
  seam?: number;
  /** Textures: the change that the join cut adds, against the grain of the image. `final` fails the texture above `STEP_LIMIT`. */
  step?: number;
  /** Layer targets: how well the edit lined up with its base. */
  registration?: { iou: number; scale: number; coverage: number };
  /** Split targets: where this output sits on its base and how it moves. Written to the atlas frame. */
  part?: PartMeta;
  /** `ukiyo plan`: how complex the asset is, and why (see `ops/complexity.ts`). */
  complexity?: Complexity;
  /** `ukiyo plan` looked at it and found nothing that moves on its own (a stone statue). */
  still?: boolean;
  /**
   * Light points, in px of this final PNG (`ops/lights.ts`). Written by
   * `ukiyo final` for light sources and split pieces that emit; `pack`
   * writes them into the atlas frame as shares of the content box.
   */
  lights?: LightPoint[];
  /**
   * The wind and light review of the asset, proposed by `ukiyo plan` and
   * approved by the user (`ukiyo proof`). Every sprite the rig
   * rules cover gets one; a game guard can require it.
   */
  effects?: EffectsReview;
  /** The review of the light points of an asset with no split (a split's lights are reviewed with its plan). */
  lightReview?: { status: ReviewStatus; note?: string; reviewedAt?: string };
  /** The images sent with the call that made this asset. */
  references?: ReferenceRecord[];
  /**
   * The last approved art of this asset, kept in `approved/` (see
   * `src/approved.ts`). `pack` ships it while the current art is a candidate
   * that is pending or rejected.
   */
  approved?: ApprovedRecord;
  /** The hash of the image (`raw.png` or the asset's frame) the cut was made from. */
  cutFrom?: string;
  /** Split, puppet and layer targets: the hash of the base final this output was made from. Tilesets: one hash over the finals of all sources. */
  builtOn?: string;
  /** Puppet limbs: the hash of the final body this output was placed on. */
  builtBody?: string;
  /** Puppet limbs: the hash of the body cut the limb was drawn on. */
  drawnOn?: string;
};

/** The frame fields of an approved asset, copied when its art was approved. */
export type ApprovedRecord = {
  /** The scale the art was exported at. */
  scale?: number;
  /** First 16 hex digits of the SHA-256 of `approved/final/<asset>.png`. */
  sha256: string;
  at: string;
  width?: number;
  height?: number;
  content?: Box;
  anchor?: { x: number; y: number };
  iso?: IsoMeta;
  isoKey?: string;
  tint?: string;
  detail?: number;
  sourceScale?: number;
  part?: PartMeta;
  lights?: LightPoint[];
  /** Split targets: the hash of the base final the approved output was cut from. */
  builtOn?: string;
  builtBody?: string;
  /** Tilesets: `TargetMeta.drawnFrom` of the approved edge. */
  drawnFrom?: string;
};

/**
 * A split target whose base final changed after its masks, light points and
 * plate were made. `redo` lists the work left. `pack` does not ship the
 * split's current outputs while it is set.
 */
export type SplitStale = {
  base: string;
  /** Hash of the base final the split must be redone for. */
  sha256: string;
  at: string;
  redo: ('masks' | 'lights' | 'plate')[];
};

/**
 * Whether the wind moves a sprite and whether it gives light. `wind`: the
 * wind materials of its moving parts, or `none`. `light`: `art` when its
 * light points come from the art (`lights`), or `none`. `hash` is the final
 * PNG's hash when the pass ran: a regenerated sprite gets a new proposal.
 */
export type EffectsReview = {
  wind: string[] | 'none';
  light: 'art' | 'none';
  /** Light points found on the asset or its split's pieces. */
  lights: number;
  /** Regions that look lit to the light detector (`lit` rule), whether or not it is a light source. */
  lit: number;
  /** Why the pass proposed what it did. */
  why: string;
  hash: string;
  /** `plan`: proposed by the pass. `hand`: set with `ukiyo approve --wind`, kept by later passes while the art is the same. */
  source: 'plan' | 'hand';
  status: ReviewStatus;
  note?: string;
  reviewedAt?: string;
};

export type Complexity = { score: number; regions: number; protrusion: number; edges: number; components: number };

/** How a piece moves, from its material in `rig.materials` and the piece's own override. The game reads it. */
export type PartRig = {
  material: string;
  rest?: { kind: string; amount: [number, number]; periodMs?: [number, number]; durationMs?: [number, number] };
  use?: { kind: string; amount: [number, number]; periodMs?: [number, number]; durationMs?: [number, number] };
  gust?: { kind: string; amount: [number, number]; periodMs?: [number, number]; durationMs?: [number, number] };
  /** Ms after its parent, per level of a chain. */
  lag: number;
  /** Ms after the sibling before it, for pieces of one material. */
  stagger: number;
  phases?: string[];
};

/**
 * One output of a `split` target, measured on its base's final PNG.
 * `x` and `y` place this frame's top-left on the base frame; `joint` is
 * the point it turns about, in this frame's px. Every output of one split
 * shares the base's canvas: drawn at these offsets they rebuild the base.
 */
export type PartMeta = {
  /** Atlas frame name of the base (`shrine-haiden`, `sheet/asset`). */
  base: string;
  /** The base frame's size in px. */
  baseWidth: number;
  baseHeight: number;
  x: number;
  y: number;
  joint: { x: number; y: number };
  /** Draw order. The plate is 0. */
  z: number;
  role: 'plate' | 'add' | 'piece';
  /** What the plate keeps under a piece (see the manifest's `mode`). */
  mode?: 'detach' | 'cover' | 'fill';
  /** The piece this one hangs from. */
  parent?: string;
  /** How it moves (a piece with a `material`). */
  rig?: PartRig;
  /** On the root of a rigged parts target: keyframed clips, by name. */
  animations?: Record<string, RigClip>;
  /** On the body of a puppet: the end that bends, in this frame's px. Its clip keys are under `id`. */
  bend?: { id: string; from: { x: number; y: number }; to: { x: number; y: number }; lagMs: number };
  /** Other art for this limb id, drawn in its place while a clip shows it. Not drawn otherwise. */
  face?: string;
  /** On the body of a front view puppet: the turn from its side view, through this view, to the mirrored side view. */
  turn?: PartTurn;
};

/**
 * Both clips start together. The side view shows before `swap[0]` and after
 * `swap[1]`, this view shows between them. `offset`: this body's joint from the
 * side body's joint, in px.
 */
export type PartTurn = { side: string; durationMs: number; swap: [number, number]; offset: { x: number; y: number }; clips: { side: RigClip; front: RigClip } };

/** A keyframed clip: per part, poses at times in ms. Channels missing from a key are the rest pose. */
export type RigClip = {
  durationMs: number;
  loop: boolean;
  /** Straight lines between the keys. Default: each key eases in and out. */
  linear?: boolean;
  /** Per limb, the face it shows from `t` on. `null` is its own art. */
  faces?: Record<string, { t: number; id: string | null }[]>;
  keys: Record<string, { t: number; a?: number; dx?: number; dy?: number; sx?: number; sy?: number }[]>;
};

export type TargetMeta = {
  target: string;
  compose: Target['compose'];
  kind: string;
  group?: string;
  prompt?: string;
  /** `prompts.version` the prompt was composed with. */
  promptVersion?: string;
  generatedAt?: string;
  provider?: string;
  /** Atlas px per CSS px the finals were exported at (`ukiyo final`). `pack` refuses a group whose scale differs. */
  finalScale?: number;
  /** Detected component count vs expected. */
  detected?: number;
  expected?: number;
  warnings: string[];
  assets: Record<string, AssetMeta>;
  /** Multipart targets: the hash of the art and placement that `motion.gif` shows. */
  motion?: string;
  /** Puppet targets: the marker colour the limbs were drawn on. */
  marker?: string;
  /** Puppet targets: the hash of the base cut the body was drawn from. Tilesets: the hash over the sources of the edited map. */
  drawnFrom?: string;
  /** Textures: the hash of the px of `repair-input.png`, the image that `frames/repair.png` is an edit of. */
  repairOf?: string;
  /**
   * Effect targets: how `cut` made the clip. `cutFrom`: the hash of the images.
   * `sources`: the frames they hold. For a loop, `start` is the source frame
   * it starts on, `blended` the last frames that are mixed with the frames
   * before the start, and `closure` the step from the last frame to the first
   * over the mean step between frames.
   */
  effect?: { cutFrom: string; sources: number; start?: number; blended?: number; closure?: number };
  /** Split targets: the review of the part plan (pieces, joints, motion). A rejected plan does not pack. */
  plan?: { status: ReviewStatus; note?: string; reviewedAt?: string };
  /** Split targets: every light of the prop, in px of the base's final PNG, each with the piece that carries it. */
  lights?: LightPoint[];
  /** The images sent with the last generation call of this target. */
  references?: ReferenceRecord[];
  /** The last run of the post-final gates. `pack` refuses the target when it failed. */
  gate?: GateRecord;
  /** The checks of `final` that this art failed. Approval and `pack` refuse the target while there is one. */
  checks?: FailedCheck[];
  /** Split targets: the hash of the base final the masks, lights and plate were made for. */
  fitsBase?: string;
  /** Split targets: the base final changed since the masks, lights and plate were made. */
  stale?: SplitStale;
};

/** The last run of the project's post-final gates (see `src/gates.ts`). */
export type GateRecord = { at: string; passed: boolean; results: { name: string; code: number; output: string; blocksPack?: boolean }[] };

/** The failed post-final gate that stops approval and `pack`, if there is one. */
export function blockingGate(meta: TargetMeta): { name: string; output: string } | undefined {
  return meta.checks?.[0] ?? meta.gate?.results.find((r) => r.code !== 0 && r.blocksPack !== false);
}

/** A check of `final` that the art failed: a defect that ukiyo measures itself, with no project gate. */
export type FailedCheck = { name: string; output: string };

/** New art: every asset goes back to the review gate. */
export function resetReview(meta: TargetMeta, names?: string[]): void {
  for (const [name, asset] of Object.entries(meta.assets)) {
    if (names && !names.includes(name)) continue;
    if (asset.missing) continue;
    meta.assets[name] = { ...asset, status: 'pending', reviewedAt: undefined, note: undefined };
  }
  meta.gate = undefined;
}

export type Stage = 'raw' | 'cut' | 'final';

export function targetDir(config: ResolvedConfig, target: string): string {
  return path.join(config.outDir, target);
}

export function rawPath(config: ResolvedConfig, target: string): string {
  return path.join(targetDir(config, target), 'raw.png');
}

export function refPath(config: ResolvedConfig, target: string): string {
  return path.join(targetDir(config, target), 'ref.png');
}

export function stagePath(config: ResolvedConfig, target: string, stage: Exclude<Stage, 'raw'>, asset: string): string {
  return path.join(targetDir(config, target), stage, `${asset}.png`);
}

export function metaPath(config: ResolvedConfig, target: string): string {
  return path.join(targetDir(config, target), 'meta.json');
}

export function readMeta(config: ResolvedConfig, target: Target): TargetMeta {
  const file = metaPath(config, target.target);
  const names = assetNames(target);
  let meta: TargetMeta;
  if (fs.existsSync(file)) {
    meta = JSON.parse(fs.readFileSync(file, 'utf8')) as TargetMeta;
  } else {
    meta = { target: target.target, compose: target.compose, kind: target.kind, group: target.group, warnings: [], assets: {} };
  }
  meta.compose = target.compose;
  meta.kind = target.kind;
  meta.group = target.group;
  // `group` had the name `game` in older meta files.
  delete (meta as { game?: string }).game;
  meta.warnings ??= [];
  meta.assets ??= {};
  for (const name of names) {
    meta.assets[name] ??= { name, status: 'pending' };
  }
  return meta;
}

export function writeMeta(config: ResolvedConfig, meta: TargetMeta): void {
  const file = metaPath(config, meta.target);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(meta, null, 2)}\n`);
}

export type StepState = 'done' | 'missing' | 'partial';

export type ReviewCount = { approved: number; rejected: number; pending: number; total: number };

export type TargetStatus = {
  target: string;
  raw: StepState;
  cut: StepState;
  final: StepState;
  packed: StepState;
  review: ReviewCount;
  /** Split targets: the review of the part plan. `pack` needs it approved. */
  plan?: ReviewStatus;
  /** The light points of assets with no split. Their review does not stop `pack`. */
  lights: ReviewCount;
  /** The wind and light reviews. They do not stop `pack`. */
  effects: ReviewCount;
  /** Approved assets whose final has another size than the frame in the atlas (`ukiyo stale`). `pack` was not run. */
  stale: string[];
  warnings: string[];
  /** Final PNGs whose size does not have the declared aspect ratio, e.g. "lamp 120x256 (declared 1:1)". */
  aspect: string[];
};

/** Final PNGs of a target that do not have its declared aspect ratio. */
export function aspectIssues(config: ResolvedConfig, target: Target): string[] {
  const declared = declaredAspect(config, target);
  if (!declared) return [];
  const issues: string[] = [];
  for (const name of assetNames(target)) {
    const size = pngSize(stagePath(config, target.target, 'final', name));
    if (size && !matchesAspect(size.width, size.height, declared.ratio)) {
      issues.push(`${name} ${size.width}x${size.height} (declared ${declared.label})`);
    }
  }
  return issues;
}

function stageState(config: ResolvedConfig, target: Target, stage: Exclude<Stage, 'raw'>): StepState {
  const names = assetNames(target);
  const present = names.filter((name) => fs.existsSync(stagePath(config, target.target, stage, name))).length;
  if (present === 0) return 'missing';
  if (present === names.length) return 'done';
  return 'partial';
}

export function targetStatus(config: ResolvedConfig, target: Target, packedNames: Set<string>, stale: string[] = []): TargetStatus {
  const meta = readMeta(config, target);
  const names = assetNames(target);
  const present = names.flatMap((name) => (meta.assets[name]?.missing ? [] : [meta.assets[name]!]));
  const count = (statuses: (ReviewStatus | undefined)[]): ReviewCount => {
    const out = { approved: 0, rejected: 0, pending: 0, total: statuses.length };
    for (const status of statuses) out[status ?? 'pending'] += 1;
    return out;
  };
  const packed = names.filter((name) => packedNames.has(frameName(target, name))).length;
  const aspect = aspectIssues(config, target);
  return {
    target: target.target,
    // A tileset is composed from its textures, and a wall is made from its base: they can have no image of their own, and nothing is cut.
    raw: fs.existsSync(rawPath(config, target.target)) || (target.compose === 'tileset' && !target.edge) || target.compose === 'iso-wall' ? 'done' : 'missing',
    cut: stageState(config, target, target.compose === 'tileset' || target.compose === 'iso-wall' ? 'final' : 'cut'),
    final: stageState(config, target, 'final'),
    packed: packed === 0 ? 'missing' : packed === names.length ? 'done' : 'partial',
    review: count(present.map((asset) => asset.status)),
    ...(target.compose === 'split' ? { plan: meta.plan?.status ?? 'pending' } : {}),
    lights: count(target.compose === 'split' || target.compose === 'effect' ? [] : present.filter((asset) => asset.lights?.length).map((asset) => asset.lightReview?.status)),
    effects: count(present.flatMap((asset) => (asset.effects ? [asset.effects.status] : []))),
    stale: stale.filter((name) => meta.assets[name]?.status === 'approved'),
    warnings: aspect.length ? [...meta.warnings, `aspect: ${aspect.join(', ')}`] : meta.warnings,
    aspect,
  };
}

export function removeOutputs(config: ResolvedConfig, target: Target, asset?: string): string[] {
  const removed: string[] = [];
  const dir = targetDir(config, target.target);
  if (!asset) {
    if (fs.existsSync(dir)) {
      // The approved art stays: a redo followed by a failed gen must not lose it, and `pack` ships it meanwhile.
      const kept = readMeta(config, target);
      for (const entry of fs.readdirSync(dir)) {
        if (entry === 'approved') continue;
        fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
        removed.push(path.join(dir, entry));
      }
      const approved = Object.entries(kept.assets).filter(([, a]) => a.approved);
      if (approved.length > 0) {
        const fresh = readMeta(config, target);
        for (const [name, a] of approved) fresh.assets[name] = { name, status: 'pending', approved: a.approved };
        writeMeta(config, fresh);
      } else if (fs.readdirSync(dir).length === 0) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    return removed;
  }
  for (const stage of ['cut', 'final'] as const) {
    const file = stagePath(config, target.target, stage, asset);
    if (fs.existsSync(file)) {
      fs.rmSync(file);
      removed.push(file);
    }
  }
  // The asset's own image is its source: drop it, so `gen` or `animate` draws it again.
  const frame = path.join(targetDir(config, target.target), 'frames', `${asset}.png`);
  // `raw.png` of a single asset holds only that asset. A sheet or a strip shares it.
  const raw = target.compose === 'single' || target.compose === 'backdrop' || target.compose === 'texture' ? [rawPath(config, target.target)] : [];
  for (const file of [frame, ...raw]) {
    if (!fs.existsSync(file)) continue;
    fs.rmSync(file);
    removed.push(file);
  }
  const meta = readMeta(config, target);
  meta.assets[asset] = { name: asset, status: 'pending', ...(meta.assets[asset]?.approved ? { approved: meta.assets[asset]!.approved } : {}) };
  writeMeta(config, meta);
  return removed;
}
