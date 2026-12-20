import type { PartMeta, PartRig, RigClip } from '../meta.js';

/**
 * Poses of multipart art: puppets, rigged parts and splits. The GIF renderer
 * runs this in Node and the Motion window runs it in the browser, so it must
 * not import anything at run time.
 */

/** Channels of a pose. `glow` (0..1) is light added over the art. Only the previews use it. */
export type Pose = { a: number; dx: number; dy: number; sx: number; sy: number; glow: number };
export type MotionKey = { t: number } & Partial<Pose>;
export type MotionClip = Omit<RigClip, 'keys'> & { keys: Record<string, MotionKey[]> };

/** One frame of the art. `x` and `y` are its place on the root frame, in px. */
export type MotionPart = Pick<PartMeta, 'x' | 'y' | 'joint' | 'z' | 'role' | 'parent' | 'face' | 'bend'> & { id: string; width: number; height: number; rest?: PartRig['rest'] };
export type MotionView = { root: string; parts: MotionPart[]; clips: Record<string, MotionClip>; turn?: PartMeta['turn'] };
/** `side` is the side view of a front view with a `turn`. */
export type MotionScene = { view: MotionView; side?: MotionView };

/** One entry of the preview: a clip, or the turn. `ms` is how long it plays. */
export type MotionItem = { label: string; ms: number; clip?: MotionClip; turn?: boolean };

/** A frame to draw: a strip of triangles. The points come in pairs, `columns + 1` of them. */
export type Mesh = {
  set: 'view' | 'side';
  /** The frame to draw. */
  id: string;
  /** The part it belongs to. It differs from `id` while a face shows. */
  part: string;
  columns: number;
  /** The pairs run left to right, each from the top to the bottom. Otherwise they run top to bottom, each from the right to the left. */
  across: boolean;
  points: number[];
  glow: number;
  /** Where the joint is now. */
  joint: [number, number];
};

const REST: Pose = { a: 0, dx: 0, dy: 0, sx: 1, sy: 1, glow: 0 };
const CHANNELS = Object.keys(REST) as (keyof Pose)[];
/** Columns of a frame that bends. */
export const BEND_COLUMNS = 48;

/** The pose of a part at `t` ms. A channel that is missing from a key is the rest pose. */
export function poseAt(clip: MotionClip | undefined, id: string, t: number): Pose {
  const keys = clip?.keys[id];
  if (!keys?.length) return REST;
  if (t <= keys[0]!.t) return { ...REST, ...keys[0] };
  for (let i = 1; i < keys.length; i += 1) {
    if (t > keys[i]!.t) continue;
    const a = { ...REST, ...keys[i - 1]! };
    const b = { ...REST, ...keys[i]! };
    const u = (t - a.t) / (b.t - a.t);
    const e = clip!.linear ? u : (1 - Math.cos(Math.PI * u)) / 2;
    const out = { ...REST };
    for (const c of CHANNELS) out[c] = a[c] + (b[c] - a[c]) * e;
    return out;
  }
  return { ...REST, ...keys.at(-1) };
}

/** The face that a limb shows at `t` ms, or `null` for its own art. */
export function faceAt(clip: MotionClip | undefined, limb: string, t: number): string | null {
  let id: string | null = null;
  for (const key of clip?.faces?.[limb] ?? []) if (t >= key.t) id = key.id;
  return id;
}

/** The turn at the tip of a bend, in degrees, for the place `u` (0..1) along it. Later places lag behind. */
export function bendAngle(clip: MotionClip | undefined, bend: { id: string; lagMs: number }, t: number, u: number): number {
  let at = t - bend.lagMs * u;
  if (at < 0) at = clip?.loop ? ((at % clip.durationMs) + clip.durationMs) % clip.durationMs : 0;
  return poseAt(clip, bend.id, at).a;
}

export type BendLine = { from: [number, number]; to: [number, number] };

/** Points of the bent spine, and the turn in radians at each. `angleAt(u)` is the full angle in degrees that the part at `u` (0..1) bends by. */
export function bentSpine(line: BendLine, angleAt: (u: number) => number, steps = BEND_COLUMNS): { x: number; y: number; turn: number }[] {
  const dx = (line.to[0] - line.from[0]) / steps;
  const dy = (line.to[1] - line.from[1]) / steps;
  const out = [{ x: line.from[0], y: line.from[1], turn: 0 }];
  for (let i = 1; i <= steps; i += 1) {
    const last = out[i - 1]!;
    const step = (angleAt((i - 0.5) / steps) * Math.PI) / 180 / steps;
    const mid = last.turn + step / 2;
    out.push({ x: last.x + dx * Math.cos(mid) - dy * Math.sin(mid), y: last.y + dx * Math.sin(mid) + dy * Math.cos(mid), turn: last.turn + step });
  }
  return out;
}

/** A 2D affine matrix: x' = a x + c y + e, y' = b x + d y + f. */
type Matrix = [number, number, number, number, number, number];
const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];

/** Angles in degrees that the user sets by hand, by part or bend id. */
export type HandPose = Record<string, number>;

/** The frames of one view at `t` ms, back to front, moved by `shift`. */
function viewMeshes(view: MotionView, set: Mesh['set'], clip: MotionClip | undefined, t: number, shift: [number, number], hand: HandPose): Mesh[] {
  const byId = new Map(view.parts.map((part) => [part.id, part]));
  const matrixOf = (part: MotionPart, depth = 0): Matrix => {
    const p = poseAt(clip, part.id, t);
    const [jx, jy] = [part.x + part.joint.x, part.y + part.joint.y];
    const r = ((p.a + (hand[part.id] ?? 0)) * Math.PI) / 180;
    const [cos, sin] = [Math.cos(r), Math.sin(r)];
    // Turn and scale about the joint, then move.
    const [a, b, c, d] = [cos * p.sx, sin * p.sx, -sin * p.sy, cos * p.sy];
    const own: Matrix = [a, b, c, d, jx + p.dx - a * jx - c * jy, jy + p.dy - b * jx - d * jy];
    const parent = part.parent && depth < view.parts.length ? byId.get(part.parent) : undefined;
    return parent ? multiply(matrixOf(parent, depth + 1), own) : own;
  };
  return view.parts.filter((part) => !part.face).sort((p, q) => p.z - q.z).map((part) => {
    const m = matrixOf(part);
    const place = (x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4] + shift[0], m[1] * x + m[3] * y + m[5] + shift[1]];
    const face = faceAt(clip, part.id, t);
    const art = (face && byId.get(face)) || part;
    const { bend } = art;
    const columns = bend ? BEND_COLUMNS : 1;
    const across = !bend || Math.abs(bend.to.x - bend.from.x) >= Math.abs(bend.to.y - bend.from.y);
    const move = bend ? bender(bend, (u) => bendAngle(clip, bend, t, u) + (hand[bend.id] ?? 0)) : (x: number, y: number): [number, number] => [x, y];
    const points: number[] = [];
    for (let i = 0; i <= columns; i += 1) {
      const pair: [number, number][] = across
        ? [[(art.width * i) / columns, 0], [(art.width * i) / columns, art.height]]
        : [[art.width, (art.height * i) / columns], [0, (art.height * i) / columns]];
      for (const [x, y] of pair) {
        const [bx, by] = move(x, y);
        points.push(...place(art.x + bx, art.y + by));
      }
    }
    return { set, id: art.id, part: part.id, columns, across, points, glow: poseAt(clip, part.id, t).glow, joint: place(part.x + part.joint.x, part.y + part.joint.y) };
  });
}

/** Moves a point of a frame with its bent spine. Before the start it stays, after the tip it moves with the tip. */
function bender(bend: NonNullable<MotionPart['bend']>, angleAt: (u: number) => number): (x: number, y: number) => [number, number] {
  const { from, to } = bend;
  const spine = bentSpine({ from: [from.x, from.y], to: [to.x, to.y] }, angleAt);
  const steps = spine.length - 1;
  const length = Math.hypot(to.x - from.x, to.y - from.y);
  const [ux, uy] = [(to.x - from.x) / length, (to.y - from.y) / length];
  const ds = length / steps;
  return (x, y) => {
    const s = Math.max(0, Math.min(steps, ((x - from.x) * ux + (y - from.y) * uy) / ds));
    const i = Math.min(steps - 1, Math.floor(s));
    const [a, b, f] = [spine[i]!, spine[i + 1]!, s - i];
    const turn = a.turn + (b.turn - a.turn) * f;
    const [rx, ry] = [x - from.x - ux * s * ds, y - from.y - uy * s * ds];
    return [a.x + (b.x - a.x) * f + rx * Math.cos(turn) - ry * Math.sin(turn), a.y + (b.y - a.y) * f + rx * Math.sin(turn) + ry * Math.cos(turn)];
  };
}

/** A number from 0 to 1 that is always the same for one text. */
function seededUnit(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return ((hash >>> 0) % 10000) / 10000;
}

const middle = (band: [number, number]): number => (band[0] + band[1]) / 2;

/**
 * The rest motion of the materials as one looping clip, for art with no clips
 * of its own. Each period is rounded so that it fits the clip a whole number of
 * times. A spin that is too slow for one full turn jumps at the end.
 */
export function restClip(parts: readonly MotionPart[]): MotionClip | undefined {
  const moving = parts.filter((part) => part.rest && !part.face);
  if (!moving.length) return undefined;
  const periodOf = (rest: NonNullable<MotionPart['rest']>): number => {
    if (rest.periodMs) return middle(rest.periodMs);
    if (rest.kind === 'spin') return 360000 / Math.max(1, Math.abs(middle(rest.amount)));
    if (rest.kind === 'glow' || rest.kind === 'shimmer') return 2500;
    return rest.kind === 'flicker' || rest.kind === 'stretch' ? 1000 : 3000;
  };
  const durationMs = Math.round(Math.max(2400, Math.min(6000, Math.max(...moving.map((part) => periodOf(part.rest!))))));
  const steps = Math.ceil(durationMs / 50);
  const keys: MotionClip['keys'] = {};
  for (const part of moving) {
    const rest = part.rest!;
    const amount = middle(rest.amount);
    const cycles = Math.max(1, Math.round(durationMs / periodOf(rest)));
    const phase = seededUnit(part.id) * Math.PI * 2;
    const fullTurns = Math.round((amount * durationMs) / 360000);
    const at = (u: number): Partial<Pose> | undefined => {
      const angle = u * cycles * Math.PI * 2 + phase;
      switch (rest.kind) {
        case 'swing':
        case 'sway':
          return { a: amount * Math.sin(angle) };
        case 'flutter':
          return { a: amount * (0.7 * Math.sin(angle) + 0.3 * Math.sin(u * Math.round(cycles * 2.7) * Math.PI * 2 + phase * 2)) };
        case 'spin':
          return { a: fullTurns ? u * fullTurns * 360 : (u * amount * durationMs) / 1000 };
        case 'flicker':
        case 'stretch':
          return { sy: 1 + amount * (0.5 + 0.5 * Math.sin(angle)) };
        case 'glow':
        case 'shimmer':
          return { glow: amount * (0.5 + 0.5 * Math.sin(angle)) };
        default:
          return undefined;
      }
    };
    if (!at(0)) continue;
    keys[part.id] = Array.from({ length: steps + 1 }, (_, i) => ({ t: (durationMs * i) / steps, ...at(i / steps) }));
  }
  return Object.keys(keys).length ? { durationMs, loop: true, linear: true, keys } : undefined;
}

/** Ms that a turn waits on each side, and that a clip that does not loop holds its last pose. */
const TURN_WAIT = 600;
const HOLD = 300;

/** What the preview plays, in order. Empty when nothing moves. */
export function timeline(scene: MotionScene): MotionItem[] {
  const { clips, turn, parts } = scene.view;
  const items: MotionItem[] = Object.entries(clips).map(([label, clip]) => ({ label, clip, ms: clip.loop ? clip.durationMs * (clip.durationMs < 1500 ? 2 : 1) : clip.durationMs + HOLD }));
  if (turn && scene.side) items.push({ label: 'turn', turn: true, ms: 2 * (turn.durationMs + TURN_WAIT) });
  if (items.length) return items;
  const rest = restClip(parts);
  return rest ? [{ label: 'rest motion', clip: rest, ms: rest.durationMs }] : [];
}

/** The time on the clock of the turn's clips. The way back is the same clips from the end to the start. */
export function turnTime(durationMs: number, t: number): number {
  const half = durationMs + TURN_WAIT;
  const u = t % (2 * half);
  return u < half ? Math.max(0, Math.min(durationMs, u - TURN_WAIT / 2)) : durationMs - Math.max(0, Math.min(durationMs, u - half - TURN_WAIT / 2));
}

/** The frames to draw at `t` ms of an item, back to front. The joint of the root (of the side view, if there is one) is at 0, 0. */
export function sceneAt(scene: MotionScene, item: MotionItem | undefined, t: number, hand: HandPose = {}): Mesh[] {
  const { view, side } = scene;
  const originOf = (v: MotionView): [number, number] => {
    const root = v.parts.find((part) => part.id === v.root);
    return root ? [root.x + root.joint.x, root.y + root.joint.y] : [0, 0];
  };
  const [ox, oy] = originOf(view);
  const offset = (side && view.turn?.offset) || { x: 0, y: 0 };
  const shift: [number, number] = [offset.x - ox, offset.y - oy];
  if (item?.turn && side && view.turn) {
    const { clips, swap, durationMs } = view.turn;
    const at = turnTime(durationMs, t);
    if (at >= swap[0] && at < swap[1]) return viewMeshes(view, 'view', clips.front, at, shift, {});
    const [sx, sy] = originOf(side);
    return viewMeshes(side, 'side', clips.side, at, [-sx, -sy], {});
  }
  const clip = item?.clip;
  return viewMeshes(view, 'view', clip, clip ? (clip.loop ? t % clip.durationMs : Math.min(t, clip.durationMs)) : 0, shift, hand);
}

/** The box around everything that the items draw, in px. */
export function sceneBounds(scene: MotionScene, items: readonly MotionItem[], stepMs = 50): { x: number; y: number; width: number; height: number } {
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  const take = (meshes: Mesh[]) => {
    for (const { points } of meshes) {
      for (let i = 0; i < points.length; i += 2) {
        x0 = Math.min(x0, points[i]!);
        x1 = Math.max(x1, points[i]!);
        y0 = Math.min(y0, points[i + 1]!);
        y1 = Math.max(y1, points[i + 1]!);
      }
    }
  };
  take(sceneAt(scene, undefined, 0));
  for (const item of items) for (let t = 0; t < item.ms; t += stepMs) take(sceneAt(scene, item, t));
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}
