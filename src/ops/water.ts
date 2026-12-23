import { eachRegion, hsv, morph, type Raster } from './raster.js';

/*
 * Water on a picture: the regions that have the colour of water. A game
 * draws shimmer on them, and the reflection of what stands over them.
 */

export type WaterDetect = { hue: [number, number]; minSat: number; minValue: number; minShare: number };

/** A water region in px of the raster. `fill` is the share of its box that is water. */
export type WaterRegion = { x: number; y: number; width: number; height: number; fill: number };

/** The water regions of `raster`, largest first. */
export function detectWater(raster: Raster, rules: WaterDetect): WaterRegion[] {
  const { width, height, data } = raster;
  let mask: Uint8Array = new Uint8Array(width * height);
  const [from, to] = rules.hue;
  for (let p = 0; p < width * height; p += 1) {
    const i = p * 4;
    if (data[i + 3]! < 128) continue;
    const [h, s, v] = hsv(data[i]!, data[i + 1]!, data[i + 2]!);
    if (s >= rules.minSat && v >= rules.minValue && (from <= to ? h >= from && h <= to : h >= from || h <= to)) mask[p] = 1;
  }
  // Thin blue lines and small blue things are not water.
  for (let k = 0; k < 2; k += 1) mask = morph(mask, width, height, false);
  for (let k = 0; k < 2; k += 1) mask = morph(mask, width, height, true);
  const regions: (WaterRegion & { area: number })[] = [];
  eachRegion(width, height, 8, (p) => Boolean(mask[p]), (pixels) => {
    if (pixels.length < rules.minShare * width * height) return;
    let [x0, y0, x1, y1] = [width, height, -1, -1];
    for (const p of pixels) {
      const x = p % width;
      const y = (p - x) / width;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    const [w, h] = [x1 - x0 + 1, y1 - y0 + 1];
    regions.push({ x: x0, y: y0, width: w, height: h, fill: Math.round((pixels.length / (w * h)) * 100) / 100, area: pixels.length });
  });
  return regions.sort((a, b) => b.area - a.area).map(({ area: _area, ...region }) => region);
}
