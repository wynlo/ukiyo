import { limbTraits } from './limbs.js';

/**
 * Ready-made clips for `puppet` targets. A clip moves each limb by the kind
 * and side in its id, so one preset fits every character.
 */
export const MOTION_PRESETS = ['breathe', 'swim', 'walk', 'wave', 'hop', 'flip'] as const;
export type MotionPreset = (typeof MOTION_PRESETS)[number];

export type ClipKey = { t: number; a?: number; dx?: number; dy?: number; sx?: number; sy?: number };
export type Clip = { durationMs: number; loop: boolean; linear?: boolean; faces?: Record<string, { t: number; id: string | null }[]>; keys: Record<string, ClipKey[]> };

/** The turn at the tip of a bending tail is larger than that of a tail on a joint. */
const BENDS: Record<MotionPreset, (swing: (duration: number, times: number, from: number, to: number) => ClipKey[]) => ClipKey[]> = {
  breathe: (swing) => swing(2400, 1, -14, 14),
  swim: (swing) => swing(1400, 1, -42, 42),
  walk: (swing) => swing(800, 1, -18, 18),
  wave: () => [{ t: 0 }, { t: 400, a: 30 }, { t: 900, a: -30 }, { t: 1300 }, { t: 1600 }],
  hop: () => [{ t: 0 }, { t: 300, a: -40 }, { t: 650, a: 25 }, { t: 900 }],
  // The tail drags behind the turn, then swings past its rest pose.
  flip: () => [{ t: 0 }, { t: 220, a: -25 }, { t: 650, a: 85 }, { t: 1100, a: -22 }, { t: 1400 }],
};

/** `height` is the height of the body in final px: moves are a share of it. `bend` is the id of the body's bending end. */
export function presetClip(preset: MotionPreset, ids: readonly string[], height: number, bend?: string): Clip {
  const clip = limbClip(preset, ids, height);
  if (bend) clip.keys[bend] = BENDS[preset](swing);
  return clip;
}

/** A swing from `from` to `to` and back, `times` times in the clip. */
const swing = (duration: number, times: number, from: number, to: number): ClipKey[] =>
  Array.from({ length: times * 2 + 1 }, (_, i) => ({ t: Math.round((duration * i) / (times * 2)), a: i % 2 ? to : from }));

function limbClip(preset: MotionPreset, ids: readonly string[], height: number): Clip {
  const keys: Record<string, ClipKey[]> = {};
  const px = (share: number) => Math.round(height * share * 10) / 10;
  // `out` turns a limb away from the body: clockwise on the left side of the image, anticlockwise on the right.
  const limbs = ids.map((id) => {
    const traits = limbTraits(id);
    return { id, ...traits, out: traits.side === 'right' ? -1 : 1 };
  });
  switch (preset) {
    case 'breathe': {
      const durationMs = 2400;
      keys.body = [{ t: 0 }, { t: 1200, sx: 0.985, sy: 1.03 }, { t: durationMs }];
      for (const limb of limbs) keys[limb.id] = limb.kind === 'tail' ? swing(durationMs, 1, -4, 4) : swing(durationMs, 1, 0, limb.out * (limb.kind === 'leg' ? 1.5 : 4));
      return { durationMs, loop: true, keys };
    }
    case 'swim': {
      const durationMs = 1400;
      keys.body = [{ t: 0, a: -2 }, { t: 350, dy: -px(0.02) }, { t: 700, a: 2 }, { t: 1050, dy: -px(0.02) }, { t: durationMs, a: -2 }];
      for (const limb of limbs) {
        // Both legs turn the same way at once, so one kicks out while the other kicks in.
        if (limb.kind === 'leg') keys[limb.id] = limb.side === 'right' ? swing(durationMs, 2, -18, 8) : swing(durationMs, 2, -8, 18);
        else if (limb.kind === 'arm' || limb.kind === 'wing') keys[limb.id] = limb.side === 'right' ? swing(durationMs, 2, 8, -10) : swing(durationMs, 2, 10, -8);
        else if (limb.kind === 'tail') keys[limb.id] = [{ t: 0, a: 8 }, { t: 350, sy: 0.9 }, { t: 700, a: -8 }, { t: 1050, sy: 0.9 }, { t: durationMs, a: 8 }];
        else keys[limb.id] = swing(durationMs, 1, limb.out * -4, limb.out * 5);
      }
      return { durationMs, loop: true, keys };
    }
    case 'walk': {
      const durationMs = 800;
      keys.body = [{ t: 0, a: -2 }, { t: 200, dy: -px(0.03) }, { t: 400, a: 2 }, { t: 600, dy: -px(0.03) }, { t: durationMs, a: -2 }];
      let step = 0;
      for (const limb of limbs) {
        if (limb.kind === 'leg' || limb.kind === 'arm') {
          // An arm swings against the leg on its side. Limbs with no side take turns.
          const first = limb.side ? limb.side === 'left' : (step += 1) % 2 === 1;
          const amount = (limb.kind === 'leg' ? 22 : -14) * (first ? 1 : -1);
          keys[limb.id] = swing(durationMs, 1, -amount, amount);
        } else keys[limb.id] = swing(durationMs, limb.kind === 'tail' ? 1 : 2, -5, 5);
      }
      return { durationMs, loop: true, keys };
    }
    case 'wave': {
      const durationMs = 1600;
      const able = limbs.filter((limb) => limb.kind === 'arm' || limb.kind === 'wing');
      const hand = able.find((limb) => limb.side === 'right') ?? able[0];
      const lean = hand ? hand.out * 5 : -5;
      keys.body = [{ t: 0 }, { t: 250, a: lean }, { t: 1300, a: lean }, { t: durationMs }];
      for (const limb of limbs) {
        if (limb === hand) keys[limb.id] = [{ t: 0 }, ...[38, 8, 38, 8, 38].map((a, i) => ({ t: 250 * (i + 1), a: limb.out * a })), { t: durationMs }];
        else if (limb.kind === 'tail') keys[limb.id] = [{ t: 0 }, { t: 400, a: 10 }, { t: 900, a: -10 }, { t: durationMs }];
        else if (limb.kind === 'gill' || limb.kind === 'head') keys[limb.id] = [{ t: 0 }, { t: 300, a: limb.out * 8 }, { t: durationMs }];
      }
      return { durationMs, loop: false, keys };
    }
    case 'hop': {
      const durationMs = 900;
      keys.body = [{ t: 0 }, { t: 150, sx: 1.06, sy: 0.92 }, { t: 400, dy: -px(0.12), sx: 0.96, sy: 1.05 }, { t: 700, sx: 1.05, sy: 0.94 }, { t: durationMs }];
      for (const limb of limbs) {
        if (limb.kind === 'tail') keys[limb.id] = [{ t: 0 }, { t: 400, sy: 1.15 }, { t: 700, sy: 0.85 }, { t: durationMs }];
        else keys[limb.id] = [{ t: 0 }, { t: 400, a: limb.out * (limb.kind === 'arm' || limb.kind === 'wing' ? 36 : limb.kind === 'leg' ? 25 : 12) }, { t: durationMs }];
      }
      return { durationMs, loop: false, keys };
    }
    case 'flip': {
      // A backward somersault of a character that faces right: it leans in, turns once, and settles.
      const durationMs = 1400;
      keys.body = [{ t: 0 }, { t: 200, a: 12, sx: 1.04, sy: 0.95 }, { t: 1050, a: -372 }, { t: durationMs, a: -360 }];
      for (const limb of limbs) {
        // The head leads the turn. The other limbs drag behind it.
        if (limb.id.split('-').includes('head')) keys[limb.id] = [{ t: 0 }, { t: 200, a: 8 }, { t: 550, a: -14 }, { t: 1100, a: 5 }, { t: durationMs }];
        else keys[limb.id] = [{ t: 0 }, { t: 200, a: -10 }, { t: 650, a: limb.kind === 'arm' || limb.kind === 'leg' ? 34 : 18 }, { t: 1100, a: -8 }, { t: durationMs }];
      }
      return { durationMs, loop: false, keys };
    }
  }
}

/** The limb that is the head. */
export const headOf = (ids: readonly string[]): string | undefined => ids.find((id) => id.split('-').includes('head'));

/** A view of a turn. `joint` and `centre` are the joint and the middle of the head, from the body's joint, in px. */
export type TurnView = { limbs: readonly string[]; bend?: string; face?: string; joint: { x: number; y: number }; centre: { x: number; y: number } };

/**
 * A turn on the spot: the side view turns away, the front view passes, and the
 * side view comes back mirrored. The body gets narrow like a solid body that
 * turns, but the head and the paws keep their width, so the head is as wide
 * in both views when they change. Both clips run on one clock.
 */
export function turnClips(side: TurnView, front: TurnView, durationMs: number): { swap: [number, number]; offset: { x: number; y: number }; clips: { side: Clip; front: Clip } } {
  const STEPS = 24;
  // The views change at 60 degrees, where the body is half as wide.
  const AT = 0.5;
  const reach = side.centre.x;
  const facing = reach < 0 ? -1 : 1;
  const near = (v: number) => Math.round(v * 1000) / 1000;
  const swap: [number, number] = [Math.round(durationMs / 3), Math.round((durationMs * 2) / 3)];
  const keys = { side: {} as Record<string, ClipKey[]>, front: {} as Record<string, ClipKey[]> };
  const add = (view: 'side' | 'front', id: string | undefined, key: ClipKey) => {
    if (id) (keys[view][id] ??= []).push(key);
  };
  const sideHead = headOf(side.limbs)!;
  const frontHead = headOf(front.limbs)!;
  // The front view leans by this much at the change.
  const LEAN = 12;
  const lean = (c: number) => facing * LEAN * (c / AT);
  for (let i = 0; i <= STEPS; i += 1) {
    const t = Math.round((durationMs * i) / STEPS);
    const c = Math.cos((Math.PI * i) / STEPS);
    const s = Math.sin((Math.PI * i) / STEPS);
    // The head gets 10% narrower at the change.
    const width = 1 - 0.1 * Math.min(1, s / Math.sin(Math.PI / 3));
    if (Math.abs(c) > AT - 0.2) {
      const head = Math.sign(c) * width;
      add('side', 'body', { t, sx: near(c) });
      // The middle of the head moves like a point of the solid body.
      add('side', sideHead, { t, sx: near(head / c), dx: near(((side.centre.x - side.joint.x) * (c - head)) / c) });
      for (const id of side.limbs) if (id !== sideHead) add('side', id, { t, sx: near(head / c), a: near(-facing * 14 * s) });
      // The tail goes down, as in the front view.
      add('side', side.bend, { t, a: near(-facing * 75 * s) });
    }
    if (Math.abs(c) < AT + 0.2) {
      const a = lean(c);
      // The body is also a little shorter at the change, because the side view is lower than this one.
      const tall = 1 - 0.15 * (Math.abs(c) / AT);
      const wide = 1 - 0.1 * (Math.abs(c) / AT);
      // Where the middle of the head lands with this lean and size. The body then moves so that it is where the head of the side view is.
      const turn = (degrees: number, x: number, y: number): [number, number] => {
        const r = (degrees * Math.PI) / 180;
        return [x * Math.cos(r) - y * Math.sin(r), x * Math.sin(r) + y * Math.cos(r)];
      };
      const [hx, hy] = turn(-a, front.centre.x - front.joint.x, (front.centre.y - front.joint.y) / tall);
      const [x, y] = turn(a, (front.joint.x + hx) * wide, (front.joint.y + hy) * tall);
      add('front', 'body', { t, sx: near(wide), sy: near(tall), a: near(a), dx: near(reach * c - x), dy: near(front.centre.y - y) });
      add('front', frontHead, { t, a: near(-a), sy: near(1 / tall) });
      for (const id of front.limbs) if (id !== frontHead) add('front', id, { t, a: near(facing * 14 * (c / AT)) });
      add('front', front.bend, { t, a: near(facing * 45 * (c / AT)) });
    }
  }
  const faces = (view: TurnView) => (view.face ? { faces: { [headOf(view.limbs)!]: [{ t: 0, id: null }, { t: Math.round(durationMs * 0.2), id: view.face }, { t: Math.round(durationMs * 0.8), id: null }] } } : {});
  const clip = (view: 'side' | 'front') => ({ durationMs, loop: false, linear: true, ...faces(view === 'side' ? side : front), keys: keys[view] });
  return { swap, offset: { x: 0, y: near(side.centre.y - front.centre.y) }, clips: { side: clip('side'), front: clip('front') } };
}
