import { emptyRaster } from './split.js';
import type { Raster } from './raster.js';

/**
 * Bends one end of a frame along a curve (a fish tail), so it needs no joint.
 * The spine is the line `from` -> `to`. Art before `from` does not move. The
 * turn grows evenly along the spine and reaches the full angle at `to`.
 */
export type BendLine = { from: [number, number]; to: [number, number] };

/** Points of the bent spine, and the turn in radians at each. `angleAt(u)` is the full angle in degrees that the part at `u` (0..1) bends by. */
export function bentSpine(line: BendLine, angleAt: (u: number) => number, steps = 48): { x: number; y: number; turn: number }[] {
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

/** `raster` with its end bent by `degrees` (positive is clockwise). For still images: games bend a mesh. */
export function bendRaster(raster: Raster, line: BendLine, degrees: number): Raster {
  const { width, height } = raster;
  const steps = 48;
  const spine = bentSpine(line, () => degrees, steps);
  const length = Math.hypot(line.to[0] - line.from[0], line.to[1] - line.from[1]);
  const [ux, uy] = [(line.to[0] - line.from[0]) / length, (line.to[1] - line.from[1]) / length];
  const ds = length / steps;
  const tangents = spine.map(({ turn }) => [ux * Math.cos(turn) - uy * Math.sin(turn), ux * Math.sin(turn) + uy * Math.cos(turn)] as const);
  const out = emptyRaster(width, height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const [px, py] = [x + 0.5, y + 0.5];
      // The part of the spine that this px lies beside: the closest place whose normal goes through the px.
      let best = Infinity;
      let sx = px;
      let sy = py;
      const take = (at: number, across: number) => {
        if (Math.abs(across) >= best) return;
        best = Math.abs(across);
        sx = line.from[0] + ux * at - uy * across;
        sy = line.from[1] + uy * at + ux * across;
      };
      /** Distances of the px along and across the spine at point `i`. */
      const beside = (i: number): [number, number] => {
        const { x: qx, y: qy } = spine[i]!;
        const [tx, ty] = tangents[i]!;
        return [(px - qx) * tx + (py - qy) * ty, (py - qy) * tx - (px - qx) * ty];
      };
      let [along, across] = beside(0);
      if (along <= 0) take(along, across);
      for (let i = 0; i < steps; i += 1) {
        const [nextAlong, nextAcross] = beside(i + 1);
        if (along >= 0 && nextAlong < 0) {
          const f = along / (along - nextAlong);
          take((i + f) * ds, across + (nextAcross - across) * f);
        }
        [along, across] = [nextAlong, nextAcross];
      }
      if (along >= 0) take(length + along, across);
      if (best === Infinity) continue;
      const fx = sx - 0.5;
      const fy = sy - 0.5;
      const x0 = Math.floor(fx);
      const y0 = Math.floor(fy);
      const sum = [0, 0, 0, 0];
      for (const [ox, oy] of [[0, 0], [1, 0], [0, 1], [1, 1]] as const) {
        const nx = x0 + ox;
        const ny = y0 + oy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const j = (ny * width + nx) * 4;
        const a = raster.data[j + 3]! * (ox ? fx - x0 : 1 - fx + x0) * (oy ? fy - y0 : 1 - fy + y0);
        sum[3]! += a;
        for (let k = 0; k < 3; k += 1) sum[k]! += raster.data[j + k]! * a;
      }
      if (sum[3]! < 0.5) continue;
      const o = (y * width + x) * 4;
      for (let k = 0; k < 3; k += 1) out.data[o + k] = Math.round(sum[k]! / sum[3]!);
      out.data[o + 3] = Math.round(sum[3]!);
    }
  }
  return out;
}
