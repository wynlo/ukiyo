import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { assetNames, isDerived, type SplitTarget, type Target } from '../manifest.js';
import { readMeta, stagePath, type AssetMeta, type EffectsReview } from '../meta.js';
import { readRaster, type Raster } from '../ops/raster.js';
import { DEFAULT_LIGHT_RULES, detectLights, effectLight, type LightPoint, type LightRules } from '../ops/lights.js';
import { detectWater, type WaterRegion } from '../ops/water.js';
import type { Core } from './core.js';

export type LightsSteps = ReturnType<typeof createLightsSteps>;

/** One hue band or a list of them, as a list. */
const bands = (hue: [number, number] | [number, number][] | undefined): [number, number][] | undefined => (hue === undefined ? undefined : typeof hue[0] === 'number' ? [hue as [number, number]] : (hue as [number, number][]));

/** Light points and the wind and light classification. */
export function createLightsSteps(core: Core) {
  const { config, manifest, groupOf, scaleFor } = core;

  // ---- split -----------------------------------------------------------------------

  // ---- lights ----------------------------------------------------------------------

  /** `rig.lights` over the defaults. */
  const lightRules = (): LightRules => {
    const own = config.rig?.lights;
    const d = DEFAULT_LIGHT_RULES;
    return {
      lit: { ...d.lit, ...(own?.lit ?? {}), core: own?.lit?.core ?? d.lit.core, hue: bands(own?.lit?.hue) ?? d.lit.hue },
      body: own?.body ?? d.body,
      open: own?.open ?? d.open,
      minArea: own?.minArea ?? d.minArea,
      minThick: own?.minThick ?? d.minThick,
      minShare: own?.minShare ?? d.minShare,
    };
  };
  /** How a split piece gives off light: its material's `emits`. */
  const emitsOf = (material: string | undefined) => (material ? config.rig?.materials[material]?.emits : undefined);
  /** Splits cut from `<target>/<asset>` that have a piece that emits light. */
  const emittingSplits = (ref: string): SplitTarget[] =>
    manifest.filter((t): t is SplitTarget => t.compose === 'split' && t.base === ref && t.pieces.some((piece) => Boolean(emitsOf(piece.material))));
  /** Whether an asset is a light source by name (`rig.lights.match`), in the atlas groups the rig rules cover. */
  const isLightSource = (target: Target, asset: string): boolean => {
    const match = config.rig?.lights?.match;
    if (!match || (config.rig?.groups && !config.rig.groups.includes(groupOf(target)))) return false;
    const subject = target.compose === 'sheet' ? (target.assets[assetNames(target).indexOf(asset)] ?? '') : 'subject' in target ? String(target.subject ?? '') : '';
    return new RegExp(match, 'i').test(`${target.target}/${asset} ${subject}`);
  };
  /**
   * The wind and light pass: what moves in the wind and what gives light,
   * for one sprite. The wind comes from its split's pieces (their materials
   * in `rig.wind.materials`), else from a trigger of a wind material. The
   * light comes from the light rules (`rig.lights.match`) or an emitting
   * piece, with the points `final` found. `lit` counts regions that look lit
   * whatever the name, so the reviewer sees a lamp the rules missed. A
   * review set by hand, or approved, is kept while the art is the same.
   */
  const proposeEffects = (target: Target, asset: string, file: string, base: Raster, own: AssetMeta | undefined, words: string, relabel = false): EffectsReview => {
    const hash = createHash('sha1').update(fs.readFileSync(file)).digest('hex').slice(0, 12);
    const kept = own?.effects;
    if (kept && kept.hash === hash && !relabel && (kept.source === 'hand' || kept.status !== 'pending')) return kept;
    const ref = `${target.target}/${asset}`;
    const windMaterials = new Set(config.rig?.wind?.materials ?? []);
    const splits = manifest.filter((t): t is SplitTarget => t.compose === 'split' && t.base === ref);
    const fromPieces = [...new Set(splits.flatMap((split) => split.pieces.map((piece) => piece.material ?? '')).filter((m) => windMaterials.has(m)))];
    const trigger = (config.rig?.triggers ?? []).find((t) => t.material && windMaterials.has(t.material) && new RegExp(t.match, 'i').test(words));
    // A split decides by its pieces; only a sprite with no split falls back to the name triggers.
    const wind: EffectsReview['wind'] = fromPieces.length ? fromPieces.sort() : !splits.length && trigger?.material ? [trigger.material] : 'none';
    const pieceLights = splits.reduce((sum, split) => sum + Object.values(readMeta(config, split).assets).reduce((n, a) => n + (a.part?.role === 'piece' || a.part?.role === 'plate' ? (a.lights?.length ?? 0) : 0), 0), 0);
    const lights = pieceLights + (own?.lights?.length ?? 0);
    const source = isLightSource(target, asset) || splits.some((split) => split.pieces.some((piece) => Boolean(emitsOf(piece.material))));
    const lit = detectLights(base, 'lit', lightRules()).length;
    const why = [
      fromPieces.length ? `split pieces of ${fromPieces.join(', ')}` : splits.length ? 'its split has no wind piece' : trigger ? `name matches "${trigger.match}" (${trigger.material}): check` : 'no wind material',
      source ? `light source by the rules, ${lights} point${lights === 1 ? '' : 's'}` : lit ? `${lit} region${lit === 1 ? '' : 's'} look lit, not a light source by the rules: check` : 'no lit regions',
    ].join('; ');
    return { wind, light: source ? 'art' : 'none', lights, lit, why, hash, source: 'plan', status: 'pending', ...(kept?.note ? { note: kept.note } : {}) };
  };
  /**
   * The lights of an asset that is not a split output, in px of its final
   * PNG: a locked hand list, or nothing when a split owns them (its pieces
   * carry them), or the `lit` regions of the whole picture for a light
   * source. `undefined` when it gives no light.
   */
  const ownLights = async (target: Target, asset: string): Promise<LightPoint[] | undefined> => {
    const hand = target.lights?.[asset];
    // Hand points are px of the final at `lightScale`: bring them to the current export scale.
    const k = scaleFor(target) / (target.lightScale ?? 2);
    if (hand?.locked) return hand.points.map((p) => ({ color: '#ffffff', intensity: 1, ...p, x: p.x * k, y: p.y * k, radius: p.radius * k }));
    if (!isLightSource(target, asset) || emittingSplits(`${target.target}/${asset}`).length > 0) return undefined;
    const file = stagePath(config, target.target, 'final', asset);
    if (!fs.existsSync(file)) return undefined;
    return detectLights(await readRaster(file), 'lit', lightRules());
  };
  /**
   * The lights of an atlas frame, in px of its final PNG. A split output
   * carries its own. A base carries its splits' lights that were cut from its
   * pixels (not those of an `add`), each tagged with its piece.
   */
  const frameLights = (target: Target, asset: string, meta: ReturnType<typeof readMeta>): LightPoint[] | undefined => {
    const own = meta.assets[asset];
    if (target.compose === 'split') return own?.lights;
    if (target.lights?.[asset]?.locked) return own?.lights;
    if (own?.lightReview?.status === 'rejected') return undefined;
    const splits = emittingSplits(`${target.target}/${asset}`);
    if (splits.length > 0) {
      const points = splits.flatMap((split) => (readMeta(config, split).lights ?? []).filter((l) => (l.from ?? 'base') === 'base'));
      return points.length ? points : undefined;
    }
    return own?.lights;
  };

  /**
   * The light of each frame of an effect that is drawn as light, in px of its
   * final PNG. `intensity` is a share of the brightest frame, so the frames
   * in order are how the light changes with time.
   */
  const effectLights = async (target: Target, outputs: string[]): Promise<Map<string, LightPoint[]>> => {
    const found = new Map<string, LightPoint[]>();
    if (target.compose !== 'effect' || target.blend !== 'add') return found;
    for (const name of outputs) {
      const file = stagePath(config, target.target, 'final', name);
      const light = fs.existsSync(file) ? effectLight(await readRaster(file)) : undefined;
      if (light) found.set(name, [light]);
    }
    const peak = Math.max(0, ...[...found.values()].map(([light]) => light!.intensity));
    for (const [light] of found.values()) light!.intensity = peak > 0 ? Math.round((light!.intensity / peak) * 100) / 100 : 0;
    return found;
  };

  /**
   * The lights of a frame with what `pack` adds: how each changes with time
   * (`flicker`) and the particles it gives off (`emitter`). A light on a
   * split piece takes them from the material of the piece. Any other light
   * takes them from `rig.lights`.
   */
  const dressLights = (target: Target, asset: string, points: LightPoint[] | undefined): LightPoint[] | undefined => {
    if (!points?.length || target.compose === 'effect') return points;
    const splits = target.compose === 'split' ? [target] : manifest.filter((t): t is SplitTarget => t.compose === 'split' && t.base === `${target.target}/${asset}`);
    const materialOf = new Map(splits.flatMap((split) => split.pieces.map((piece) => [piece.id, piece.material ? config.rig?.materials[piece.material] : undefined] as const)));
    return points.map((point) => {
      const from = point.piece ? materialOf.get(point.piece) : config.rig?.lights;
      return { ...point, ...(from?.flicker ? { flicker: from.flicker } : {}), ...(from?.emitter ? { emitter: from.emitter } : {}) };
    });
  };

  /** Whether an asset is searched for water (`rig.water.match`). */
  const hasWater = (target: Target, asset: string): boolean => {
    const match = config.rig?.water?.match;
    if (!match || isDerived(target) || target.compose === 'effect' || target.compose === 'texture' || target.compose === 'tileset' || target.compose === 'iso-wall') return false;
    const subject = target.compose === 'sheet' ? (target.assets[assetNames(target).indexOf(asset)] ?? '') : 'subject' in target ? String(target.subject ?? '') : '';
    return new RegExp(match, 'i').test(`${target.target}/${asset} ${subject}`);
  };

  /** The water regions of an asset, in px of its final PNG. `undefined` when it is not searched or has none. */
  const ownWater = async (target: Target, asset: string): Promise<WaterRegion[] | undefined> => {
    const rules = config.rig?.water;
    const file = stagePath(config, target.target, 'final', asset);
    if (!rules || !hasWater(target, asset) || !fs.existsSync(file)) return undefined;
    const found = detectWater(await readRaster(file), rules);
    return found.length ? found : undefined;
  };

  return { lightRules, emitsOf, isLightSource, proposeEffects, ownLights, frameLights, effectLights, dressLights, ownWater };
}
