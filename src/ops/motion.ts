import { limbTraits } from './limbs.js';

/**
 * Ready-made clips for `puppet` targets. A clip moves each limb by the kind
 * and side in its id, so one preset fits every character.
 */
export const MOTION_PRESETS = ['breathe', 'swim', 'walk', 'wave', 'hop'] as const;
export type MotionPreset = (typeof MOTION_PRESETS)[number];

export type ClipKey = { t: number; a?: number; dx?: number; dy?: number; sx?: number; sy?: number };
export type Clip = { durationMs: number; loop: boolean; keys: Record<string, ClipKey[]> };

/** `height` is the height of the body in final px: moves are a share of it. */
export function presetClip(preset: MotionPreset, ids: readonly string[], height: number): Clip {
  const keys: Record<string, ClipKey[]> = {};
  const px = (share: number) => Math.round(height * share * 10) / 10;
  // `out` turns a limb away from the body: clockwise on the left side of the image, anticlockwise on the right.
  const limbs = ids.map((id) => {
    const traits = limbTraits(id);
    return { id, ...traits, out: traits.side === 'right' ? -1 : 1 };
  });
  /** A swing from `from` to `to` and back, `times` times in the clip. */
  const swing = (duration: number, times: number, from: number, to: number): ClipKey[] =>
    Array.from({ length: times * 2 + 1 }, (_, i) => ({ t: Math.round((duration * i) / (times * 2)), a: i % 2 ? to : from }));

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
  }
}
