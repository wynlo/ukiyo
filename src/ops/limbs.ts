import { alphaBounds } from './crop.js';
import type { LimbRegion, RemovedArt } from './puppet.js';
import type { Raster } from './raster.js';

/**
 * Finds which part of the approved art is which limb. The body edit removed
 * the limbs, so every removed region is a limb or a part of one. The limb's
 * id says where to look: "left-arm" is on the left side of the image, about
 * two thirds down the body.
 */
export type LimbKind = 'head' | 'gill' | 'wing' | 'arm' | 'leg' | 'tail';
export type LimbTraits = { kind: LimbKind | null; side: 'left' | 'right' | null };

const KIND_WORDS: [LimbKind, RegExp][] = [
  ['tail', /^tails?$/],
  ['leg', /^(legs?|foot|feet|boots?|shoes?|hind)$/],
  ['arm', /^(arms?|hands?|paws?|sleeves?|claws?|mittens?|flippers?)$/],
  ['wing', /^(wings?|fins?)$/],
  ['gill', /^(gills?|cheeks?)$/],
  ['head', /^(ears?|horns?|antennae?|antlers?|hair|buns?|ponytails?|pigtails?|topknot)$/],
];
/** Height of each kind's joint on the body: 0 is the top of the body, 1 the bottom. */
const KIND_Y: Record<LimbKind, number> = { head: 0.1, gill: 0.4, wing: 0.55, arm: 0.65, leg: 0.95, tail: 0.95 };

/** Reads the kind and side of a limb from its id. Left and right are the sides of the image. */
export function limbTraits(id: string): LimbTraits {
  const words = id.split('-');
  const kind = KIND_WORDS.find(([, pattern]) => words.some((word) => pattern.test(word)))?.[0] ?? null;
  return { kind, side: words.includes('left') ? 'left' : words.includes('right') ? 'right' : null };
}

/** The prompt text of a limb that has no `label`. */
export function limbLabel(id: string): string {
  const words = id.split('-');
  const side = limbTraits(id).side;
  const name = words.filter((word) => word !== side).join(' ') || id;
  return side ? `the ${name} at the ${side} side of the image` : `the ${name}`;
}

/** `spare`: how many removed regions fit none of the limbs. */
export type LimbMatch = { regions: Map<string, LimbRegion[]>; missing: string[]; unsure: [string, string][]; spare: number };

/** The cost of a limb with no region. */
const NONE = 10;
/** How far past the middle of the body, as a share of its width, a "left" or "right" limb can join it (a turned character). */
const PAST_MIDDLE = 0.15;

/** Assigns the removed regions to the limbs. A region far on the other side than a limb's name says is never that limb. */
export function matchLimbs(character: Raster, body: Raster, art: RemovedArt, ids: readonly string[]): LimbMatch {
  const box = alphaBounds(body)!;
  const found = art.regions.map((region) => {
    const at = region.contact.length >= 3 ? region.contact : region.pixels;
    let x = 0;
    let y = 0;
    for (const p of at) {
      x += p % character.width;
      y += Math.floor(p / character.width);
    }
    const rgb = [0, 0, 0];
    for (const p of region.pixels) for (let c = 0; c < 3; c += 1) rgb[c]! += character.data[p * 4 + c]! / region.pixels.length;
    return { region, x: (x / at.length - box.x) / box.width, y: (y / at.length - box.y) / box.height, rgb };
  });
  const traits = ids.map(limbTraits);
  const cost = (limb: number, at: { x: number; y: number }): number => {
    const { kind, side } = traits[limb]!;
    const wrongSide = side === 'left' ? at.x - 0.5 : side === 'right' ? 0.5 - at.x : 0;
    // Legs and a tail join the body at the same height: the tail is the one in the middle or far out at one side.
    const middle = kind === 'tail' ? Math.min(Math.abs(at.x - 0.5), 0.4) : 0;
    return (kind ? Math.abs(at.y - KIND_Y[kind]) : 0.4) + (wrongSide > PAST_MIDDLE ? NONE * 2 : wrongSide > 0 ? 2 + wrongSide : 0) + middle;
  };

  // The cheapest way to give each limb one region. `best[mask]`: the limbs in `mask` have one of the regions so far.
  const size = 1 << ids.length;
  // With fewer regions than limbs, a limb can stay without one at a high price.
  let best: { cost: number; picks: (number | undefined)[] }[] = Array.from({ length: size }, (_, mask) => {
    let count = 0;
    for (let bit = mask; bit; bit &= bit - 1) count += 1;
    return { cost: count * NONE, picks: [] };
  });
  found.forEach((region, r) => {
    const next = [...best];
    for (let mask = 1; mask < size; mask += 1) {
      for (let limb = 0; limb < ids.length; limb += 1) {
        if (!(mask & (1 << limb))) continue;
        const before = best[mask ^ (1 << limb)]!;
        const total = before.cost + cost(limb, region);
        if (total >= next[mask]!.cost) continue;
        const picks = [...before.picks];
        picks[limb] = r;
        next[mask] = { cost: total, picks };
      }
    }
    best = next;
  });
  const picks = ids.map((_, limb) => best[size - 1]!.picks[limb]);

  const regions = new Map<string, LimbRegion[]>();
  ids.forEach((id, limb) => {
    const r = picks[limb];
    if (r !== undefined) regions.set(id, [found[r]!.region]);
  });
  // More regions than limbs: a limb has several parts (three gills). Give each to the limb that fits by place and colour.
  let spare = 0;
  found.forEach((region, r) => {
    if (picks.includes(r)) return;
    let choice = -1;
    let low = Infinity;
    ids.forEach((_, limb) => {
      const own = picks[limb];
      if (own === undefined || cost(limb, region) >= NONE) return;
      const rgb = found[own]!.rgb;
      const total = cost(limb, region) + Math.hypot(rgb[0]! - region.rgb[0]!, rgb[1]! - region.rgb[1]!, rgb[2]! - region.rgb[2]!) / 100;
      if (total < low) {
        low = total;
        choice = limb;
      }
    });
    if (choice >= 0) regions.get(ids[choice]!)!.push(region.region);
    else spare += 1;
  });

  // Two limbs whose regions fit the other one as well: the names do not say which is which.
  const unsure: [string, string][] = [];
  for (let a = 0; a < ids.length; a += 1) {
    for (let b = a + 1; b < ids.length; b += 1) {
      const [ra, rb] = [picks[a], picks[b]];
      if (ra === undefined || rb === undefined) continue;
      const swapped = cost(a, found[rb]!) + cost(b, found[ra]!);
      if (swapped - cost(a, found[ra]!) - cost(b, found[rb]!) < 0.08) unsure.push([ids[a]!, ids[b]!]);
    }
  }
  return { regions, missing: ids.filter((id) => !regions.has(id)), unsure, spare };
}
