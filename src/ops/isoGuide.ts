import sharp from 'sharp';
import { diamondSize, toScreen, type Footprint } from './iso.js';

/**
 * Guide images for isometric art: the footprint as a box, or a room, drawn at
 * the exact angle. A generation call sends them as a reference, because an
 * image model follows a picture of the angle better than text.
 */

type Point = { x: number; y: number };
const LINE = '#5B6472';
const FACES = { top: '#F1F3F5', left: '#D9DEE3', right: '#C3CAD1' };

const polygon = (points: Point[], fill: string): string =>
  `<polygon points="${points.map((p) => `${p.x.toFixed(2)},${p.y.toFixed(2)}`).join(' ')}" fill="${fill}" stroke="${LINE}" stroke-width="3" stroke-linejoin="round"/>`;

const draw = async (width: number, height: number, shapes: string[], background: string): Promise<Buffer> =>
  sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="${background}"/>${shapes.join('')}</svg>`))
    .png()
    .toBuffer();

/** A box on the footprint, `rise` cells tall, in the middle of a square image. */
export async function boxGuide(footprint: Footprint, rise: number, background = '#FFFFFF', size = 1024): Promise<Buffer> {
  const [w, d] = footprint;
  const unit = diamondSize(footprint, 1);
  const tile = (size * 0.8) / Math.max(unit.width, unit.height + rise);
  const up = rise * tile;
  const left = size / 2 - ((w - d) * tile) / 4;
  const top = (size - (unit.height * tile + up)) / 2 + up;
  const at = (x: number, y: number, z: number): Point => {
    const p = toScreen(x, y, tile);
    return { x: left + p.x, y: top + p.y - z };
  };
  return draw(
    size,
    size,
    [
      polygon([at(0, d, 0), at(w, d, 0), at(w, d, up), at(0, d, up)], FACES.left),
      polygon([at(w, 0, 0), at(w, d, 0), at(w, d, up), at(w, 0, up)], FACES.right),
      polygon([at(0, 0, up), at(w, 0, up), at(w, d, up), at(0, d, up)], FACES.top),
    ],
    background,
  );
}

/** The floor and the two back walls of a room, in the middle of the image. The walls are `rise` cells tall. */
export async function roomGuide(width: number, height: number, footprint: Footprint, rise: number, background = '#FFFFFF'): Promise<Buffer> {
  const [w, d] = footprint;
  const unit = diamondSize(footprint, 1);
  const tile = Math.min((width * 0.94) / unit.width, (height * 0.94) / (unit.height + rise));
  const up = rise * tile;
  const left = width / 2 - ((w - d) * tile) / 4;
  const top = (height - unit.height * tile - up) / 2 + up;
  const at = (x: number, y: number, z: number): Point => {
    const p = toScreen(x, y, tile);
    return { x: left + p.x, y: top + p.y - z };
  };
  return draw(
    width,
    height,
    [
      // The left wall faces right, away from the light, like the right side of a box.
      polygon([at(0, 0, 0), at(0, d, 0), at(0, d, up), at(0, 0, up)], FACES.right),
      polygon([at(0, 0, 0), at(w, 0, 0), at(w, 0, up), at(0, 0, up)], FACES.left),
      polygon([at(0, 0, 0), at(w, 0, 0), at(w, d, 0), at(0, d, 0)], FACES.top),
    ],
    background,
  );
}
