/*
 * Particle emitters: rain, snow, petals, embers and the like.
 *
 * ukiyo makes the particle sprites as art. How they move is data: an emitter
 * record that `pack` writes to `meta.emitters`. Engines have no shared
 * emitter format, so the record is engine-neutral. The Phaser and React
 * references show how to convert it.
 *
 * Lengths are CSS px and times are ms or seconds, as named. Angles are
 * degrees: 0 is right, 90 is down.
 */

export const PARTICLE_PRESETS = ['rain', 'snow', 'petals', 'leaves', 'fireflies', 'embers', 'sparks', 'dust', 'bubbles', 'smoke'] as const;
export type ParticlePreset = (typeof PARTICLE_PRESETS)[number];

export type Emitter = {
  /**
   * Where particles start. `top`: along the top edge of the view (weather).
   * `area`: anywhere in the view. `point`: at the emitter (a flame tip, feet).
   */
  zone: 'top' | 'area' | 'point';
  /** Particles a second. For `top` and `area`, at a view 400 px wide: a wider view gets more. */
  rate: number;
  /** With `burst`, that many particles start at once and `rate` is not used (a puff of dust). */
  burst?: number;
  /** How long a particle lives: least and most. */
  lifespanMs: [number, number];
  /** Start speed, px a second: least and most. */
  speed: [number, number];
  /** The direction of the start speed, and how far a particle may differ from it to each side. */
  angle: number;
  spread: number;
  /** Pull on a particle, px a second each second, on x and y. Up is negative y. */
  gravity: [number, number];
  /** Size from start to end, as a share of `size`. */
  scale: [number, number];
  /** Opacity over the life of a particle, at equal steps. `[0, 1, 0]` fades in and out. */
  alpha: number[];
  /** Turn rate, degrees a second: least and most. */
  rotate: [number, number];
  /** A side to side move: how far, and the time of one swing. */
  sway?: { amount: number; periodMs: number };
  /** `add` for particles that give light. */
  blend: 'add' | 'alpha';
  /** The longest side of a particle at scale 1. */
  size: number;
};

export const EMITTER_PRESETS: Record<ParticlePreset, Emitter> = {
  rain: { zone: 'top', rate: 120, lifespanMs: [600, 900], speed: [600, 900], angle: 100, spread: 2, gravity: [0, 0], scale: [1, 1], alpha: [0.7, 0.7], rotate: [0, 0], blend: 'alpha', size: 18 },
  snow: { zone: 'top', rate: 18, lifespanMs: [6000, 10000], speed: [30, 70], angle: 90, spread: 12, gravity: [0, 0], scale: [1, 1], alpha: [0, 1, 1, 0], rotate: [-20, 20], sway: { amount: 14, periodMs: 3200 }, blend: 'alpha', size: 6 },
  petals: { zone: 'top', rate: 5, lifespanMs: [5000, 8000], speed: [40, 90], angle: 110, spread: 20, gravity: [0, 8], scale: [1, 1], alpha: [0, 1, 1, 0], rotate: [-120, 120], sway: { amount: 26, periodMs: 2400 }, blend: 'alpha', size: 12 },
  leaves: { zone: 'top', rate: 3, lifespanMs: [4500, 7000], speed: [50, 110], angle: 115, spread: 25, gravity: [0, 14], scale: [1, 1], alpha: [0, 1, 1, 0], rotate: [-160, 160], sway: { amount: 34, periodMs: 2000 }, blend: 'alpha', size: 16 },
  fireflies: { zone: 'area', rate: 3, lifespanMs: [3000, 6000], speed: [4, 18], angle: 270, spread: 180, gravity: [0, 0], scale: [1, 1], alpha: [0, 1, 0.3, 1, 0], rotate: [0, 0], sway: { amount: 10, periodMs: 2600 }, blend: 'add', size: 8 },
  embers: { zone: 'point', rate: 8, lifespanMs: [1000, 2000], speed: [20, 50], angle: 270, spread: 25, gravity: [0, -30], scale: [1, 0], alpha: [1, 1, 0], rotate: [0, 0], sway: { amount: 6, periodMs: 900 }, blend: 'add', size: 6 },
  sparks: { zone: 'point', rate: 0, burst: 14, lifespanMs: [250, 550], speed: [120, 260], angle: 270, spread: 70, gravity: [0, 500], scale: [1, 0.3], alpha: [1, 1, 0], rotate: [0, 0], blend: 'add', size: 5 },
  dust: { zone: 'point', rate: 0, burst: 6, lifespanMs: [300, 500], speed: [20, 60], angle: 270, spread: 80, gravity: [0, -10], scale: [0.6, 1.4], alpha: [0.6, 0], rotate: [-40, 40], blend: 'alpha', size: 14 },
  bubbles: { zone: 'point', rate: 4, lifespanMs: [1500, 3000], speed: [20, 45], angle: 270, spread: 12, gravity: [0, -6], scale: [0.5, 1], alpha: [0, 0.9, 0.9, 0], rotate: [0, 0], sway: { amount: 8, periodMs: 1400 }, blend: 'alpha', size: 10 },
  smoke: { zone: 'point', rate: 6, lifespanMs: [1800, 3200], speed: [14, 30], angle: 270, spread: 14, gravity: [0, -8], scale: [0.5, 1.8], alpha: [0, 0.5, 0.3, 0], rotate: [-25, 25], sway: { amount: 10, periodMs: 2200 }, blend: 'alpha', size: 22 },
};

/** The emitter of a target: its preset, with the values the target sets. */
export function emitterOf(setting: { preset: ParticlePreset } & Partial<Emitter>): Emitter {
  const { preset, ...own } = setting;
  const set = Object.fromEntries(Object.entries(own).filter(([, value]) => value !== undefined));
  const { burst, ...emitter } = { ...EMITTER_PRESETS[preset], ...set };
  // `burst: 0` turns the burst of a preset off, and `rate` counts again.
  return burst ? { ...emitter, burst } : emitter;
}

/** A seeded random generator. The proof GIF of an emitter must be the same on each run. */
function random(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

export type Particle = { x: number; y: number; scale: number; alpha: number; turn: number; sprite: number };

/** The value of a list of equal steps at `t`, 0 to 1. */
const along = (steps: number[], t: number): number => {
  if (steps.length === 1) return steps[0]!;
  const at = Math.min(steps.length - 1.0001, Math.max(0, t * (steps.length - 1)));
  const i = Math.floor(at);
  return steps[i]! + (steps[i + 1]! - steps[i]!) * (at - i);
};

/**
 * The particles of an emitter at each frame of a preview, in px of a view
 * `width` x `height`. A point emitter is at the centre of the view, lower for
 * one that sends particles up. A burst repeats once a second. The preview
 * starts after `warmMs`, so the view is already full.
 */
export function simulate(emitter: Emitter, sprites: number, width: number, height: number, frames: number, stepMs: number, warmMs = 4000): Particle[][] {
  const next = random(7);
  const between = ([from, to]: [number, number]): number => from + (to - from) * next();
  type Live = { x: number; y: number; vx: number; vy: number; age: number; life: number; turn: number; spin: number; phase: number; sprite: number };
  const live: Live[] = [];
  const origin = { x: width / 2, y: emitter.gravity[1] < 0 || emitter.angle > 180 ? height * 0.8 : height * 0.4 };
  const spawn = () => {
    const angle = ((emitter.angle + (next() * 2 - 1) * emitter.spread) * Math.PI) / 180;
    const speed = between(emitter.speed);
    const at = emitter.zone === 'top' ? { x: next() * width * 1.4 - width * 0.2, y: -emitter.size } : emitter.zone === 'area' ? { x: next() * width, y: next() * height } : origin;
    live.push({ x: at.x, y: at.y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed, age: 0, life: between(emitter.lifespanMs), turn: next() * 360, spin: between(emitter.rotate), phase: next() * Math.PI * 2, sprite: Math.floor(next() * sprites) });
  };
  const rate = emitter.zone === 'point' ? emitter.rate : (emitter.rate * width) / 400;
  let [owed, clock] = [0, 0];
  const out: Particle[][] = [];
  const total = Math.round(warmMs / stepMs) + frames;
  for (let step = 0; step < total; step += 1) {
    if (emitter.burst) {
      if (Math.floor(clock / 1000) !== Math.floor((clock - stepMs) / 1000) || step === 0) for (let i = 0; i < emitter.burst; i += 1) spawn();
    } else {
      owed += (rate * stepMs) / 1000;
      for (; owed >= 1; owed -= 1) spawn();
    }
    const dt = stepMs / 1000;
    for (const p of live) {
      p.vx += emitter.gravity[0] * dt;
      p.vy += emitter.gravity[1] * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.turn += p.spin * dt;
      p.age += stepMs;
    }
    for (let i = live.length - 1; i >= 0; i -= 1) if (live[i]!.age >= live[i]!.life) live.splice(i, 1);
    clock += stepMs;
    if (step < total - frames) continue;
    out.push(
      live.map((p) => {
        const t = p.age / p.life;
        const sway = emitter.sway ? Math.sin(p.phase + (p.age / emitter.sway.periodMs) * Math.PI * 2) * emitter.sway.amount : 0;
        return { x: p.x + sway, y: p.y, scale: emitter.scale[0] + (emitter.scale[1] - emitter.scale[0]) * t, alpha: along(emitter.alpha, t), turn: p.turn, sprite: p.sprite };
      }),
    );
  }
  return out;
}
