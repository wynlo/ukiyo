import { openMask } from './body.js';
import { colorDistance, luminance, parseHex, type Raster } from './raster.js';
import { alphaBounds } from './crop.js';
import { sample, type Transform } from './register.js';
import { blendFill, dilate, emptyRaster } from './split.js';

/**
 * Pixel steps of `puppet` targets: a character whose limbs are cut from its
 * approved art, or drawn on its own body in one edit per limb (`draw`).
 *
 * 1. `lockBody`: the body edit (the approved character without its limbs)
 *    gives only the pixels behind the limbs. Every other pixel is the
 *    approved art.
 * 2. `removedArt`, `cutLimb`: the limbs are what the body edit removed. A limb
 *    behind the body gets a round root, so its joint shows no gap.
 *
 * For a limb with `draw`:
 *
 * 3. `markBody`: the body in shades of one marker colour that the character
 *    does not use. The model draws one limb on it in the real colours.
 * 4. `limbPixels`: every pixel of the limb edit that is not in the marker
 *    colour is the limb. This includes the part that lies over the body, so
 *    the limb has the overlap a joint needs.
 * 5. `estimateJoint`: the centre of that overlap.
 */

const ALPHA_ON = 128;
/** The marker shades of `markBody`: dark art gets the first share of the marker colour, light art the full colour. */
const DARKEST = 0.6;
const MARKERS = ['#FF3FD0', '#20D8F0', '#9BE800', '#FF8A00', '#8A4DFF', '#3F7BFF'];

/** Distance of a colour to the marker's shades (from half the marker to the full marker). */
function markerDistance(r: number, g: number, b: number, marker: { r: number; g: number; b: number }): number {
  const length = marker.r ** 2 + marker.g ** 2 + marker.b ** 2;
  const k = Math.max(0.5, Math.min(1, (r * marker.r + g * marker.g + b * marker.b) / length));
  return colorDistance(r, g, b, marker.r * k, marker.g * k, marker.b * k);
}

/**
 * The marker colour farthest from every colour of the character and from the
 * background. `distance` is how far the closest 1% of the art is from it.
 */
export function pickMarker(character: Raster, background: string): { hex: string; distance: number } {
  const bg = parseHex(background);
  let best = { hex: MARKERS[0]!, distance: -1 };
  for (const hex of MARKERS) {
    const marker = parseHex(hex);
    const distances: number[] = [];
    for (let i = 0; i < character.data.length; i += 4 * 7) {
      if ((character.data[i + 3] ?? 0) < 250) continue;
      distances.push(markerDistance(character.data[i]!, character.data[i + 1]!, character.data[i + 2]!, marker));
    }
    distances.sort((a, b) => a - b);
    const art = distances[Math.floor(distances.length * 0.01)] ?? Infinity;
    const distance = Math.min(art, markerDistance(bg.r, bg.g, bg.b, marker));
    if (distance > best.distance) best = { hex, distance };
  }
  return best;
}

/** The body in shades of the marker colour. The shades keep the face and the clothes visible to the model. */
export function markBody(body: Raster, hex: string): Raster {
  const marker = parseHex(hex);
  const data = Buffer.from(body.data);
  for (let i = 0; i < data.length; i += 4) {
    const k = DARKEST + (1 - DARKEST) * (luminance(data[i]!, data[i + 1]!, data[i + 2]!) / 255);
    data[i] = Math.round(marker.r * k);
    data[i + 1] = Math.round(marker.g * k);
    data[i + 2] = Math.round(marker.b * k);
  }
  return { ...body, data };
}

/**
 * Clears every connected region smaller than `share` of the largest one. A
 * small region stays when `wanted` is true for at least half of its pixels.
 */
export function keepLargeRegions(raster: Raster, share: number, wanted: (p: number) => boolean = () => false): void {
  const { width, height, data } = raster;
  const label = new Int32Array(width * height);
  const sizes = [0];
  const votes = [0];
  for (let start = 0; start < label.length; start += 1) {
    if (label[start] || (data[start * 4 + 3] ?? 0) === 0) continue;
    const id = sizes.length;
    sizes.push(0);
    votes.push(0);
    const stack = [start];
    label[start] = id;
    while (stack.length) {
      const p = stack.pop()!;
      sizes[id]! += 1;
      if (wanted(p)) votes[id]! += 1;
      const x = p % width;
      for (const q of [x > 0 ? p - 1 : -1, x < width - 1 ? p + 1 : -1, p - width, p + width]) {
        if (q < 0 || q >= label.length || label[q] || (data[q * 4 + 3] ?? 0) === 0) continue;
        label[q] = id;
        stack.push(q);
      }
    }
  }
  const largest = sizes.reduce((a, b) => Math.max(a, b), 0);
  for (let p = 0; p < label.length; p += 1) if (label[p] && sizes[label[p]!]! < largest * share && votes[label[p]!]! * 2 < sizes[label[p]!]!) data.fill(0, p * 4, p * 4 + 4);
}

/** Every `step`-th pixel of a raster as a small grid: colour, and whether the art is solid there. */
function grid(raster: Raster, step: number) {
  const width = Math.ceil(raster.width / step);
  const height = Math.ceil(raster.height / step);
  const rgb = new Float32Array(width * height * 3);
  const on = new Uint8Array(width * height);
  let count = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (Math.min(raster.height - 1, Math.floor((y + 0.5) * step)) * raster.width + Math.min(raster.width - 1, Math.floor((x + 0.5) * step))) * 4;
      const p = y * width + x;
      if ((raster.data[i + 3] ?? 0) < ALPHA_ON) continue;
      on[p] = 1;
      count += 1;
      for (let c = 0; c < 3; c += 1) rgb[p * 3 + c] = raster.data[i + c]!;
    }
  }
  return { width, height, rgb, on, count, step };
}

/**
 * Finds the body edit on the character: p_edit = scale * p_character + t.
 * `register` compares silhouettes, and here the silhouettes differ by the
 * removed limbs. This compares colours at each place, so the face and the
 * clothes decide the fit. `iou` is matching area over total area.
 */
export function registerBody(character: Raster, edit: Raster): Transform {
  const cb = alphaBounds(character, ALPHA_ON - 1);
  const eb = alphaBounds(edit, ALPHA_ON - 1);
  if (!cb || !eb) throw new Error('empty silhouette; nothing to register');
  const longest = Math.max(cb.width, cb.height);
  const search = (samples: number) => {
    const a = grid(character, Math.max(1, longest / samples));
    const b = grid(edit, Math.max(1, longest / samples / 2));
    return (scale: number, tx: number, ty: number): number => {
      let hit = 0;
      for (let y = 0; y < a.height; y += 1) {
        const ey = Math.floor((scale * (y + 0.5) * a.step + ty) / b.step);
        if (ey < 0 || ey >= b.height) continue;
        for (let x = 0; x < a.width; x += 1) {
          const p = y * a.width + x;
          if (!a.on[p]) continue;
          const ex = Math.floor((scale * (x + 0.5) * a.step + tx) / b.step);
          if (ex < 0 || ex >= b.width) continue;
          const q = ey * b.width + ex;
          if (!b.on[q]) continue;
          const d = (a.rgb[p * 3]! - b.rgb[q * 3]!) ** 2 + (a.rgb[p * 3 + 1]! - b.rgb[q * 3 + 1]!) ** 2 + (a.rgb[p * 3 + 2]! - b.rgb[q * 3 + 2]!) ** 2;
          if (d <= 48 * 48) hit += 1;
        }
      }
      const editArea = (b.count * b.step ** 2) / (scale * a.step) ** 2;
      return hit / Math.max(1, a.count + editArea - hit);
    };
  };
  const coarse = search(40);
  const guess = Math.max(eb.width / cb.width, eb.height / cb.height);
  let best: Transform = { scale: guess, tx: 0, ty: 0, iou: -1 };
  // The edit can have any scale: the limbs may set the size of the character's box.
  for (let k = 0; k <= 20; k += 1) {
    const scale = guess * (0.75 + k * 0.035);
    const step = (longest * scale) / 26;
    const cx = eb.x + eb.width / 2 - scale * (cb.x + cb.width / 2);
    const cy = eb.y + eb.height / 2 - scale * (cb.y + cb.height / 2);
    for (let j = -7; j <= 7; j += 1) {
      for (let i = -7; i <= 7; i += 1) {
        const iou = coarse(scale, cx + i * step, cy + j * step);
        if (iou > best.iou) best = { scale, tx: cx + i * step, ty: cy + j * step, iou };
      }
    }
  }
  // Pattern search about the centre of the character, so a change of scale does not move it.
  const mx = cb.x + cb.width / 2;
  const my = cb.y + cb.height / 2;
  let delta = (longest * best.scale) / 40;
  let scaleDelta = 0.02;
  for (const samples of [90, 220]) {
    const score = search(samples);
    best.iou = score(best.scale, best.tx, best.ty);
    const stop = (longest * best.scale) / samples / 4;
    while (delta >= stop) {
      let moved = false;
      for (const [ds, dx, dy] of [[scaleDelta, 0, 0], [-scaleDelta, 0, 0], [0, delta, 0], [0, -delta, 0], [0, 0, delta], [0, 0, -delta]] as const) {
        const scale = best.scale * (1 + ds);
        const tx = best.tx + dx + (best.scale - scale) * mx;
        const ty = best.ty + dy + (best.scale - scale) * my;
        const iou = score(scale, tx, ty);
        if (iou > best.iou + 1e-6) {
          best = { scale, tx, ty, iou };
          moved = true;
        }
      }
      if (!moved) {
        delta /= 2;
        scaleDelta /= 2;
      }
    }
    delta = stop * 4;
    scaleDelta = 0.006;
  }
  return best;
}

/** Thickness in px, on each side, of the differences that are edge noise at the size of this character. Small art has thin limbs. */
function noiseRadius(character: Raster, most: number): number {
  const box = alphaBounds(character);
  return box ? Math.max(1, Math.min(most, Math.max(box.width, box.height) / 128)) : most;
}

/**
 * The most the edit may draw outside the character, and change on the body it
 * kept, before it counts as a new drawing. Art it removed does not count: the
 * head of a chibi can be most of the character.
 */
const MAX_OUTSIDE = 0.04;
const MAX_CHANGED = 0.6;

export type LockedBody = {
  raster: Raster;
  /** Share of the approved character that the edit changed (the limbs, when the edit is good). */
  changed: number;
  /** Area the edit drew outside the approved character, as a share of it. */
  outside: number;
  /** The edit is a new drawing of the body: `raster` is the whole edit, not the approved pixels. */
  redrawn: boolean;
};

/**
 * The approved character without its limbs. `edit` is the body edit on the
 * canvas of `character`. A pixel the edit did not change stays the approved
 * pixel, so the body keeps the approved look. When the edit drew the body
 * again in another shape, approved and new pixels do not fit together: then
 * the whole edit is the body. `redrawn` sets that choice instead of measuring.
 * `covered` marks px a limb hid: they come from the edit also when the limb had
 * the colour of the body, which the comparison does not see as a change.
 */
export function lockBody(character: Raster, edit: Raster, options: { redrawn?: boolean; threshold?: number; covered?: Uint8Array } = {}): LockedBody {
  const threshold = options.threshold ?? 48;
  const { width, height } = character;
  const region = new Uint8Array(width * height);
  const beyond = new Uint8Array(width * height);
  let solid = 0;
  let outside = 0;
  for (let p = 0; p < region.length; p += 1) {
    const i = p * 4;
    const x = p % width;
    const y = (p - x) / width;
    const on = (character.data[i + 3] ?? 0) >= ALPHA_ON;
    if (on) solid += 1;
    const editOn = (edit.data[i + 3] ?? 0) >= ALPHA_ON;
    if (!on && !editOn) continue;
    let same = false;
    for (let oy = -2; oy <= 2 && !same; oy += 1) {
      for (let ox = -2; ox <= 2 && !same; ox += 1) {
        const nx = x + ox;
        const ny = y + oy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const j = (ny * width + nx) * 4;
        // An edit px outside the character only needs solid character art near it.
        if (!on) same = (character.data[j + 3] ?? 0) >= ALPHA_ON;
        else same = (edit.data[j + 3] ?? 0) >= ALPHA_ON && colorDistance(character.data[i]!, character.data[i + 1]!, character.data[i + 2]!, edit.data[j]!, edit.data[j + 1]!, edit.data[j + 2]!) <= threshold;
      }
    }
    if (same) continue;
    if (on) region[p] = 1;
    else {
      outside += 1;
      beyond[p] = 1;
    }
  }
  // Slivers along an outline are a small misregistration, not a change.
  const core = openMask(region, width, height, noiseRadius(character, 1.5));
  let changed = 0;
  let kept = 0;
  let repainted = 0;
  for (let p = 0; p < core.length; p += 1) {
    changed += core[p]!;
    if ((edit.data[p * 4 + 3] ?? 0) < ALPHA_ON || (character.data[p * 4 + 3] ?? 0) < ALPHA_ON) continue;
    kept += 1;
    repainted += core[p]!;
  }
  const share = { changed: changed / Math.max(1, solid), outside: outside / Math.max(1, solid) };
  const redrawn = options.redrawn ?? (repainted > kept * MAX_CHANGED || share.outside > MAX_OUTSIDE);
  const raster: Raster = { ...character, data: Buffer.from(redrawn ? edit.data : character.data) };
  if (options.covered) for (let p = 0; p < core.length; p += 1) if (options.covered[p]) core[p] = 1;
  if (!redrawn && (changed > 0 || options.covered)) {
    const region = dilate(core, width, height, 4);
    // The body can reach a little past a removed limb: take that edge from the edit too.
    const edge = dilate(core, width, height, Math.max(4, Math.round(Math.sqrt(solid) * 0.04)));
    // The approved outline there is soft. Inside the wider body it would show as a thin line, so take the edit for it.
    const soft = new Uint8Array(region.length);
    for (let p = 0; p < region.length; p += 1) if (edge[p] && (character.data[p * 4 + 3] ?? 0) < 250 && (edit.data[p * 4 + 3] ?? 0) >= 250) soft[p] = 1;
    const line = dilate(soft, width, height, 3);
    for (let p = 0; p < region.length; p += 1) if ((beyond[p] && edge[p]) || line[p]) region[p] = 1;
    // A wide fade hides the small shade difference between the edit and the approved art.
    blendFill(raster, edit, region, Math.max(2, Math.round(Math.sqrt(solid) * 0.025)));
  }
  // Scraps of a removed limb go. A small separate part of the character (a sparkle) that the edit kept stays.
  keepLargeRegions(raster, 0.02, (p) => (character.data[p * 4 + 3] ?? 0) >= ALPHA_ON && (edit.data[p * 4 + 3] ?? 0) >= ALPHA_ON);
  return { raster, ...share, redrawn };
}

/**
 * The limb of a limb edit: every pixel that is not in the marker colour.
 * `body` is the silhouette of the body on the same canvas. A pixel on the
 * border between the limb and the marker mixes both colours, so it takes the
 * colour of the closest pure limb pixel. With `behind`, the body hides the
 * limb's root, so a faded root stays solid.
 */
export function limbPixels(edit: Raster, markerHex: string, body: Raster, threshold: number, behind = false): Raster {
  const { width, height } = edit;
  const marker = parseHex(markerHex);
  const count = width * height;
  const keep = new Float32Array(count);
  const marked = new Uint8Array(count);
  for (let p = 0; p < count; p += 1) {
    const i = p * 4;
    if ((edit.data[i + 3] ?? 0) < 16) continue;
    const d = markerDistance(edit.data[i]!, edit.data[i + 1]!, edit.data[i + 2]!, marker);
    keep[p] = Math.max(0, Math.min(1, (d - threshold * 0.5) / (threshold * 0.5)));
    if (keep[p] === 0) marked[p] = 1;
  }
  const nearMarker = dilate(marked, width, height, 1);

  // A thin line along the body's silhouette is the body's outline, drawn again in a dark colour. It is not limb.
  const solidBody = new Uint8Array(count);
  let top = height;
  let bottom = 0;
  for (let p = 0; p < count; p += 1) {
    if ((body.data[p * 4 + 3] ?? 0) < ALPHA_ON) continue;
    solidBody[p] = 1;
    const y = Math.floor(p / width);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  const thin = Math.max(1.5, (bottom - top) / 110);
  const reach = Math.ceil(thin * 2) + 2;
  const empty = new Uint8Array(count);
  for (let p = 0; p < count; p += 1) empty[p] = solidBody[p] ? 0 : 1;
  const outer = dilate(solidBody, width, height, reach);
  const inner = dilate(empty, width, height, reach);
  const any = new Uint8Array(count);
  for (let p = 0; p < count; p += 1) any[p] = keep[p]! > 0 ? 1 : 0;
  const thick = dilate(openMask(any, width, height, thin), width, height, 1);
  for (let p = 0; p < count; p += 1) if (outer[p] && inner[p] && !thick[p]) keep[p] = 0;

  const out = emptyRaster(width, height);
  const pure = (q: number) => keep[q] === 1 && !nearMarker[q] && (edit.data[q * 4 + 3] ?? 0) >= 200;
  for (let p = 0; p < count; p += 1) {
    if (keep[p]! <= 0) continue;
    const i = p * 4;
    let from = p;
    if (keep[p]! < 1 || nearMarker[p]) {
      const x = p % width;
      const y = (p - x) / width;
      let best = Infinity;
      for (let oy = -4; oy <= 4; oy += 1) {
        for (let ox = -4; ox <= 4; ox += 1) {
          const nx = x + ox;
          const ny = y + oy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const d = ox * ox + oy * oy;
          if (d < best && pure(ny * width + nx)) [best, from] = [d, ny * width + nx];
        }
      }
      if (best === Infinity) continue;
    }
    edit.data.copy(out.data, i, from * 4, from * 4 + 3);
    out.data[i + 3] = Math.round((edit.data[i + 3] ?? 0) * keep[p]!);
  }
  clearFade(out, edit, marked, marker, behind);
  keepLargeRegions(out, 0.1);
  return out;
}

/** Width in px of the soft edge between a limb and the marker. */
const RIM = 5;

/** For each px, the index of the nearest px of `from` (by steps), or -1 farther than `reach` steps. */
function nearest(from: Uint8Array, width: number, height: number, reach: number): { source: Int32Array; steps: Int32Array } {
  const source = new Int32Array(from.length).fill(-1);
  const steps = new Int32Array(from.length).fill(-1);
  const queue: number[] = [];
  for (let p = 0; p < from.length; p += 1) {
    if (!from[p]) continue;
    source[p] = p;
    steps[p] = 0;
    queue.push(p);
  }
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const p = queue[cursor]!;
    if (steps[p]! >= reach) continue;
    const x = p % width;
    for (const n of [x > 0 ? p - 1 : -1, x < width - 1 ? p + 1 : -1, p - width, p + width]) {
      if (n < 0 || n >= from.length || source[n] !== -1) continue;
      source[n] = source[p]!;
      steps[n] = steps[p]! + 1;
      queue.push(n);
    }
  }
  return { source, steps };
}

/**
 * The model often fades the root of a limb into the marker body. A px of that
 * fade mixes the limb's colour and the marker. The marker is taken out of it,
 * and the share of the limb is its alpha, so the root fades into the real body.
 * Only px that join the marker through other mixed px are part of a fade.
 */
function clearFade(limb: Raster, edit: Raster, marked: Uint8Array, marker: { r: number; g: number; b: number }, solid: boolean): void {
  const { width, height } = limb;
  const box = alphaBounds(limb);
  if (!box) return;
  const reach = Math.max(6, Math.round(Math.max(box.width, box.height) * 0.4));
  // Soft px at an edge are mixed too: only clean marker px give the marker's shade.
  const clean = new Uint8Array(marked.length);
  for (let p = 0; p < clean.length; p += 1) {
    const i = p * 4;
    if (marked[p] && edit.data[i + 3]! >= 250 && markerDistance(edit.data[i]!, edit.data[i + 1]!, edit.data[i + 2]!, marker) < 12) clean[p] = 1;
  }
  const body = nearest(clean, width, height, reach);
  // Limb px far from the marker have the limb's own colour.
  const deep = new Uint8Array(marked.length);
  for (let p = 0; p < deep.length; p += 1) if ((limb.data[p * 4 + 3] ?? 0) >= 250 && body.steps[p] === -1) deep[p] = 1;
  const own = nearest(deep, width, height, width + height);
  // At a hard edge, the limb can have another colour than farther in (a patch). There the px just inside the edge count.
  const rim = nearest(marked, width, height, RIM);
  const inside = new Uint8Array(marked.length);
  for (let p = 0; p < inside.length; p += 1) if ((limb.data[p * 4 + 3] ?? 0) >= 250 && rim.steps[p] === -1) inside[p] = 1;
  const local = nearest(inside, width, height, RIM * 3);

  /** How far a px is a mix of the marker and the limb px `l`: the share of the limb, and the distance to a pure mix. */
  const mix = (p: number, l: number): { share: number; off: number } => {
    const m = body.source[p]! * 4;
    let dot = 0;
    let length = 0;
    for (let c = 0; c < 3; c += 1) {
      const span = limb.data[l * 4 + c]! - edit.data[m + c]!;
      dot += (edit.data[p * 4 + c]! - edit.data[m + c]!) * span;
      length += span * span;
    }
    const share = Math.max(0, Math.min(1, dot / Math.max(1, length)));
    let off = 0;
    for (let c = 0; c < 3; c += 1) off += (edit.data[p * 4 + c]! - edit.data[m + c]! - share * (limb.data[l * 4 + c]! - edit.data[m + c]!)) ** 2;
    return { share, off: Math.sqrt(off) };
  };
  /** The limb px whose colour is mixed into `p`, with its share. Null when `p` is not a mix: it is a detail of the limb. */
  const mixOf = (p: number): { share: number; l: number } | null => {
    if (body.source[p]! < 0) return null;
    // The limb's own colour comes first: in a soft fade, the px just inside the edge are mixed too.
    for (const l of [own.source[p]!, rim.steps[p]! >= 0 ? local.source[p]! : -1]) {
      if (l < 0) continue;
      const { share, off } = mix(p, l);
      if (off <= 48) return share <= 0.985 ? { share, l } : null;
    }
    return null;
  };
  const seen = Uint8Array.from(marked);
  const queue: number[] = [];
  for (let p = 0; p < marked.length; p += 1) if (marked[p]) queue.push(p);
  const fade: { p: number; share: number; l: number }[] = [];
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const p = queue[cursor]!;
    const x = p % width;
    for (const n of [x > 0 ? p - 1 : -1, x < width - 1 ? p + 1 : -1, p - width, p + width]) {
      if (n < 0 || n >= seen.length || seen[n]) continue;
      seen[n] = 1;
      if (!limb.data[n * 4 + 3]) continue;
      const found = mixOf(n);
      if (!found) continue;
      fade.push({ p: n, ...found });
      queue.push(n);
    }
  }
  const colors = fade.map(({ p, share, l }) => {
    const m = body.source[p]! * 4;
    // With little of the limb in it, a px says little about the limb's colour.
    const trust = Math.max(0, Math.min(1, (share - 0.4) / 0.4));
    return [0, 1, 2].map((c) => {
      const unmixed = Math.max(0, Math.min(255, (edit.data[p * 4 + c]! - (1 - share) * edit.data[m + c]!) / Math.max(0.05, share)));
      return Math.round(unmixed * trust + limb.data[l * 4 + c]! * (1 - trust));
    });
  });
  fade.forEach(({ p, share }, n) => {
    for (let c = 0; c < 3; c += 1) limb.data[p * 4 + c] = colors[n]![c]!;
    if (!solid) limb.data[p * 4 + 3] = Math.min(limb.data[p * 4 + 3]!, Math.round((edit.data[p * 4 + 3] ?? 0) * share));
  });
}

/** The px that limbs cover, and a narrow band round them where they can cast a shade on the body. */
export function coveredBy(limbs: readonly Raster[]): Uint8Array {
  const { width, height } = limbs[0]!;
  const mask = new Uint8Array(width * height);
  for (const limb of limbs) for (let p = 0; p < mask.length; p += 1) if ((limb.data[p * 4 + 3] ?? 0) > 8) mask[p] = 1;
  return dilate(mask, width, height, Math.max(4, Math.round(Math.max(width, height) * 0.012)));
}

export type JointEstimate = {
  joint: [number, number];
  /** Share of the limb that lies over the parent. 0: it does not touch the parent. */
  overlap: number;
};

/** The joint of a limb: the centre of its overlap with its parent, or the limb's own centre when they do not touch. */
export function estimateJoint(limb: Raster, parent: Raster): JointEstimate | null {
  const { width, height } = limb;
  const all = { n: 0, x: 0, y: 0 };
  const shared = { n: 0, x: 0, y: 0 };
  for (let p = 0; p < width * height; p += 1) {
    if ((limb.data[p * 4 + 3] ?? 0) < ALPHA_ON) continue;
    const x = p % width;
    const y = (p - x) / width;
    const over = (parent.data[p * 4 + 3] ?? 0) >= ALPHA_ON;
    for (const sum of over ? [all, shared] : [all]) {
      sum.n += 1;
      sum.x += x + 0.5;
      sum.y += y + 0.5;
    }
  }
  if (all.n === 0) return null;
  const of = shared.n > 0 ? shared : all;
  return { joint: [of.x / of.n, of.y / of.n], overlap: shared.n / all.n };
}

export type PuppetPart = { id: string; raster: Raster; z: number; joint: [number, number]; parent?: string };

/** The parts drawn in `z` order, each limb turned by `degrees` about its joint, after its parent. */
export function posePuppet(parts: readonly PuppetPart[], degrees: number): Raster {
  const { width, height } = parts[0]!.raster;
  const out = emptyRaster(width, height);
  const byId = new Map(parts.map((part) => [part.id, part]));
  for (const part of [...parts].sort((a, b) => a.z - b.z)) {
    // The inverse of the pose, from the root to the part.
    const chain: PuppetPart[] = [];
    for (let at: PuppetPart | undefined = part; at && at.id !== 'body' && chain.length < parts.length; at = at.parent ? byId.get(at.parent) : undefined) chain.unshift(at);
    const box = alphaBounds(part.raster, 0);
    if (!box) continue;
    const angle = (-degrees * Math.PI) / 180;
    const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        let [sx, sy] = [x + 0.5, y + 0.5];
        for (const { joint } of chain) {
          const dx = sx - joint[0];
          const dy = sy - joint[1];
          [sx, sy] = [joint[0] + dx * cos - dy * sin, joint[1] + dx * sin + dy * cos];
        }
        if (sx < box.x - 1 || sy < box.y - 1 || sx > box.x + box.width + 1 || sy > box.y + box.height + 1) continue;
        const [r, g, b, alpha] = sample(part.raster, sx - 0.5, sy - 0.5);
        if (alpha <= 0) continue;
        const i = (y * width + x) * 4;
        const a = alpha / 255;
        const under = (out.data[i + 3] ?? 0) / 255;
        const total = a + under * (1 - a);
        out.data[i] = Math.round((r * a + out.data[i]! * under * (1 - a)) / total);
        out.data[i + 1] = Math.round((g * a + out.data[i + 1]! * under * (1 - a)) / total);
        out.data[i + 2] = Math.round((b * a + out.data[i + 2]! * under * (1 - a)) / total);
        out.data[i + 3] = Math.round(total * 255);
      }
    }
  }
  return out;
}

/** The regions of a mask that have at least `min` pixels. */
function regions(mask: Uint8Array, width: number, height: number, min: number): number[][] {
  const seen = new Uint8Array(mask.length);
  const out: number[][] = [];
  for (let start = 0; start < mask.length; start += 1) {
    if (!mask[start] || seen[start]) continue;
    const list = [start];
    seen[start] = 1;
    for (let i = 0; i < list.length; i += 1) {
      const p = list[i]!;
      const x = p % width;
      for (const q of [x > 0 ? p - 1 : -1, x < width - 1 ? p + 1 : -1, p - width, p + width]) {
        if (q < 0 || q >= mask.length || !mask[q] || seen[q]) continue;
        seen[q] = 1;
        list.push(q);
      }
    }
    if (list.length >= min) out.push(list);
  }
  return out;
}

/**
 * A face: `limb` with the px that `edit` changed on it. The edit is a whole
 * new image, so its head can lie some px from the limb. It is first moved and
 * sized to the closest match, or the edges of the limb's own patches would
 * count as changes. `changed` is the share of the limb that changed.
 */
export function faceOn(limb: Raster, edit: Raster): { raster: Raster; changed: number } {
  const { width, height } = limb;
  const box = alphaBounds(limb)!;
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const step = Math.max(1, Math.round(Math.max(box.width, box.height) / 160));
  const error = (scale: number, dx: number, dy: number): number => {
    let sum = 0;
    for (let y = box.y; y < box.y + box.height; y += step) {
      for (let x = box.x; x < box.x + box.width; x += step) {
        const i = (y * width + x) * 4;
        if (limb.data[i + 3]! < 250) continue;
        const ex = Math.round(cx + (x - cx) * scale + dx);
        const ey = Math.round(cy + (y - cy) * scale + dy);
        const j = (ey * width + ex) * 4;
        // A limit per px, so the changed eyes do not pull the match.
        if (ex < 0 || ey < 0 || ex >= width || ey >= height || edit.data[j + 3]! < ALPHA_ON) sum += 60;
        else sum += Math.min(60, colorDistance(limb.data[i]!, limb.data[i + 1]!, limb.data[i + 2]!, edit.data[j]!, edit.data[j + 1]!, edit.data[j + 2]!));
      }
    }
    return sum;
  };
  let best = { scale: 1, dx: 0, dy: 0 };
  let least = error(1, 0, 0);
  const reach = Math.max(2, Math.round(Math.max(box.width, box.height) * 0.02));
  for (let move = reach, size = 0.01; move >= 0.5; move /= 2, size /= 2) {
    for (let again = true; again; ) {
      again = false;
      const from = best;
      for (const scale of [from.scale - size, from.scale, from.scale + size]) {
        for (const dx of [from.dx - move, from.dx, from.dx + move]) {
          for (const dy of [from.dy - move, from.dy, from.dy + move]) {
            if (Math.abs(scale - 1) > 0.05 || Math.abs(dx) > reach * 2 || Math.abs(dy) > reach * 2) continue;
            const e = error(scale, dx, dy);
            if (e < least) {
              least = e;
              best = { scale, dx, dy };
              again = true;
            }
          }
        }
      }
    }
  }
  const seen: Raster = { ...limb, data: Buffer.alloc(limb.data.length) };
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4;
      if (limb.data[i + 3] === 0) continue;
      const fx = Math.min(width - 1.001, Math.max(0, cx + (x - cx) * best.scale + best.dx));
      const fy = Math.min(height - 1.001, Math.max(0, cy + (y - cy) * best.scale + best.dy));
      const x0 = Math.floor(fx);
      const y0 = Math.floor(fy);
      let alpha = 0;
      const sum = [0, 0, 0];
      for (const [ox, oy, w] of [[0, 0, (1 - fx + x0) * (1 - fy + y0)], [1, 0, (fx - x0) * (1 - fy + y0)], [0, 1, (1 - fx + x0) * (fy - y0)], [1, 1, (fx - x0) * (fy - y0)]] as const) {
        const j = ((y0 + oy) * width + x0 + ox) * 4;
        const a = w * edit.data[j + 3]!;
        alpha += a;
        for (let c = 0; c < 3; c += 1) sum[c]! += a * edit.data[j + c]!;
      }
      if (alpha > 0) for (let c = 0; c < 3; c += 1) seen.data[i + c] = Math.round(sum[c]! / alpha);
      seen.data[i + 3] = Math.min(Math.round(alpha), limb.data[i + 3]!);
    }
  }
  const { raster, changed } = lockBody(limb, seen, { redrawn: false });
  for (let p = 3; p < raster.data.length; p += 4) raster.data[p] = limb.data[p]!;
  return { raster, changed };
}

/** The raster flipped left to right about the vertical line at `x`, then moved down by `dy` px. */
export function flipRaster(raster: Raster, x: number, dy = 0): Raster {
  const { width, height } = raster;
  const data = Buffer.alloc(raster.data.length);
  const span = Math.round(x * 2) - 1;
  for (let py = 0; py < height; py += 1) {
    const ty = py + dy;
    if (ty < 0 || ty >= height) continue;
    for (let px = 0; px < width; px += 1) {
      const tx = span - px;
      if (tx < 0 || tx >= width) continue;
      const from = (py * width + px) * 4;
      raster.data.copy(data, (ty * width + tx) * 4, from, from + 4);
    }
  }
  return { ...raster, data };
}

/** One connected piece of removed art. `contact`: its pixels that touch the body. */
export type LimbRegion = { pixels: number[]; contact: number[] };
/** The art the body edit removed. `mask` holds every region. */
export type RemovedArt = { mask: Uint8Array; regions: LimbRegion[] };

/** What the body edit removed from the approved art, where `inside` is true. */
export function removedArt(character: Raster, body: Raster, inside: (x: number, y: number) => boolean = () => true, threshold = 48): RemovedArt {
  const { width, height } = character;
  const removed = new Uint8Array(width * height);
  let solid = 0;
  for (let p = 0; p < removed.length; p += 1) {
    const i = p * 4;
    if ((character.data[i + 3] ?? 0) < 8) continue;
    solid += 1;
    if (!inside(p % width, Math.floor(p / width))) continue;
    const covered = (body.data[i + 3] ?? 0) >= ALPHA_ON;
    const d = Math.hypot(character.data[i]! - body.data[i]!, character.data[i + 1]! - body.data[i + 1]!, character.data[i + 2]! - body.data[i + 2]!);
    if (!covered || d > threshold) removed[p] = 1;
  }
  // Thin lines along the body are small differences of its edge and not a limb.
  const radius = noiseRadius(character, 3);
  const mask = dilate(openMask(removed, width, height, radius), width, height, Math.ceil(radius) + 1);
  for (let p = 0; p < mask.length; p += 1) if (!removed[p]) mask[p] = 0;
  const found = regions(mask, width, height, Math.max(12, Math.round(solid * 0.002)));
  return {
    mask,
    regions: found.map((pixels) => ({ pixels, contact: contactWith(pixels, mask, body) })),
  };
}

/** The pixels of a limb that touch `hub`: the body, or the limb this one hangs from. Pixels in `mask` do not count as hub. */
export function contactWith(pixels: readonly number[], mask: Uint8Array, hub: Raster): number[] {
  const { width } = hub;
  return pixels.filter((p) => {
    const x = p % width;
    return [x > 0 ? p - 1 : -1, x < width - 1 ? p + 1 : -1, p - width, p + width].some((q) => q >= 0 && q < mask.length && !mask[q] && (hub.data[q * 4 + 3] ?? 0) >= ALPHA_ON);
  });
}

/** The share of a limb that lies over the body. */
export function shareOverBody(limb: readonly LimbRegion[], body: Raster): number {
  let over = 0;
  let total = 0;
  for (const { pixels } of limb) {
    total += pixels.length;
    for (const p of pixels) if ((body.data[p * 4 + 3] ?? 0) >= ALPHA_ON) over += 1;
  }
  return over / Math.max(1, total);
}

/**
 * Cuts a limb from the approved art: the pixels of its regions. `body` is the
 * part it hangs from. The joint is the middle of the contact line. With `behind`, the body hides the limb's root, so each region gets a round root
 * under the body: a disc on the middle of its contact line, as wide as that
 * line. A limb that turns about the middle of the disc shows no gap.
 */
export function cutLimb(character: Raster, body: Raster, core: Uint8Array, limbs: readonly LimbRegion[], behind: boolean): { raster: Raster; joint: [number, number] | null } {
  const { width, height } = character;
  const under = new Uint8Array(width * height);
  for (let p = 0; p < under.length; p += 1) if ((body.data[p * 4 + 3] ?? 0) >= 8) under[p] = 1;
  const root = dilate(under, width, height, 3);
  const raster: Raster = { ...character, data: Buffer.alloc(character.data.length) };
  const joints: [number, number, number][] = [];
  for (const { pixels: region, contact } of limbs) {
    for (const p of region) character.data.copy(raster.data, p * 4, p * 4, p * 4 + 4);
    if (contact.length < 3) continue;
    // The ends of the contact line are the two contact pixels farthest apart.
    const far = (from: number) => contact.reduce((best, p) => (Math.hypot((p % width) - (from % width), Math.floor(p / width) - Math.floor(from / width)) > Math.hypot((best % width) - (from % width), Math.floor(best / width) - Math.floor(from / width)) ? p : best), from);
    const a = far(contact[0]!);
    const b = far(a);
    const cx = ((a % width) + (b % width)) / 2;
    const cy = (Math.floor(a / width) + Math.floor(b / width)) / 2;
    const radius = Math.hypot((a % width) - (b % width), Math.floor(a / width) - Math.floor(b / width)) / 2;
    joints.push([cx, cy, radius]);
    if (!behind) continue;
    // Colours for the root come from solid limb pixels a little away from the body's edge.
    const limb = new Uint8Array(width * height);
    for (const p of region) if ((character.data[p * 4 + 3] ?? 0) > 250) limb[p] = 1;
    const nearBody = new Uint8Array(width * height);
    for (const p of contact) nearBody[p] = 1;
    const edge = dilate(nearBody, width, height, 3);
    const band = dilate(nearBody, width, height, 9);
    let source = region.filter((p) => limb[p] && band[p] && !edge[p]);
    if (source.length === 0) source = region.filter((p) => limb[p]);
    if (source.length === 0) source = region;
    const step = Math.max(1, Math.floor(source.length / 160));
    const samples = source.filter((_, i) => i % step === 0);
    for (let y = Math.max(0, Math.floor(cy - radius)); y <= Math.min(height - 1, Math.ceil(cy + radius)); y += 1) {
      for (let x = Math.max(0, Math.floor(cx - radius)); x <= Math.min(width - 1, Math.ceil(cx + radius)); x += 1) {
        const p = y * width + x;
        const distance = Math.hypot(x - cx, y - cy);
        // Limb pixels on the contact line are mixed with the body's colour, so they are painted too.
        if (distance > radius || (core[p] && !edge[p]) || !root[p]) continue;
        let total = 0;
        const rgb = [0, 0, 0];
        for (const q of samples) {
          const w = 1 / ((x - (q % width)) ** 2 + (y - Math.floor(q / width)) ** 2 + 4) ** 1.5;
          total += w;
          for (let c = 0; c < 3; c += 1) rgb[c]! += w * character.data[q * 4 + c]!;
        }
        for (let c = 0; c < 3; c += 1) raster.data[p * 4 + c] = Math.round(rgb[c]! / total);
        // The rim of the disc is soft. A limb pixel there keeps its own alpha.
        raster.data[p * 4 + 3] = Math.max(raster.data[p * 4 + 3]!, Math.round(255 * Math.min(1, radius - distance)));
      }
    }
  }
  const weight = joints.reduce((sum, j) => sum + j[2], 0);
  return { raster, joint: weight > 0 ? [joints.reduce((s, j) => s + j[0] * j[2], 0) / weight, joints.reduce((s, j) => s + j[1] * j[2], 0) / weight] : null };
}
