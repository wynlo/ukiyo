import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp, { type OverlayOptions } from 'sharp';
import { approvedOf, approvedPath, fileSha } from '../approved.js';
import { loadConfig, type ResolvedConfig } from '../config.js';
import { assetNames, isTileArt, loadManifest, splitRef, type Manifest, type Target } from '../manifest.js';
import { blockingGate, rawPath, readMeta, stagePath, targetDir, type AssetMeta, type ReviewStatus, type TargetMeta } from '../meta.js';
import { motionGifPath, motionHash, previewBackground, renderLoop, renderMotion, renderParticles, renderStill, renderStrip, type ArtSource } from '../motion/gif.js';
import { finalScene, isMultipart, packedScene, type SceneArt } from '../motion/scene.js';
import { toScreen, type IsoMeta } from '../ops/iso.js';
import { parseHex, readRaster, toSharp } from '../ops/raster.js';
import { surfaceFrames } from '../ops/surface.js';
import { emitterOf } from '../ops/particles.js';
import { faceRows, sampleFront } from '../ops/front.js';
import { BLOCK, sampleMap, tileBoard } from '../ops/tileset.js';
import { cellPx } from '../view.js';
import { applyEffectsChange, applyLightsChange, applyPlanChange, approvalProblem, reviewAssets } from './apply.js';
import { COLORS, drawBoard, escapeXml, tinted, type Card, type Line, type Picture } from './board.js';

/**
 * `ukiyo proof`: draws the art that waits for review into numbered PNG boards
 * and GIFs, to look at without a server. `proof.json` keeps what each number
 * shows and a hash of it, so a number approves only the art that was drawn.
 */

/** The ground of the proof of an effect. Effects are light or pale, so the ground is dark. */
const EFFECT_GROUND = '#16161d';

export const PROOF_KINDS = ['art', 'tiles', 'multipart', 'lights', 'wind'] as const;
export type ProofKind = (typeof PROOF_KINDS)[number];

/** One number of a proof: one review, or every review of one multipart target. */
export type ProofItem = {
  n: number;
  kind: ProofKind;
  /** ukiyo.json of its project, relative to the project of the proof. */
  config: string;
  target: string;
  /** The assets whose review the number sets. */
  assets: string[];
  /** The number also sets the review of the split's part plan. */
  plan?: boolean;
  /** Hash of what was drawn. */
  sha: string;
};
export type Proof = { id: number; at: string; items: ProofItem[]; files: string[] };

export type ProofProject = { config: ResolvedConfig; manifest: Manifest };
export type ProofOptions = {
  targets?: string[];
  groups?: string[];
  status?: ReviewStatus | 'all';
  only?: ProofKind[];
  /** The most numbers. A target is never divided. 0: no limit. */
  limit?: number;
  /** Add a details board for every target, not only for targets with a problem. */
  details?: boolean;
  /** Draw multipart GIFs from the packed atlas as well. */
  packed?: boolean;
};
export type ProofResult = { proof?: Proof; dir?: string; /** Numbers left out by `limit`. */ hidden: number; /** Assets with no final to review. */ notReady: string[] };

const KEEP = 10;
const PIECE_COLORS = ['#d9412e', '#2f7fd6', '#2e9e57', '#c77a12', '#8a4fd1', '#1c9aa6', '#c2408f', '#6b8a1e', '#7a4a2a', '#4b5fd6', '#d1608a', '#0f766e', '#9a3412', '#6d28d9'];

export function proofsDir(config: ResolvedConfig): string {
  return path.join(path.dirname(config.manifestPath), 'proofs');
}

// ---- items ----------------------------------------------------------------------------

type Entry = { project: ProofProject; target: Target; meta: TargetMeta; item: Omit<ProofItem, 'n'> };

/** Hash of what a number shows. Other art, joints, lights or wind give another hash. */
function shaOf({ config, manifest }: ProofProject, target: Target, item: Pick<ProofItem, 'kind' | 'assets'>): string {
  const meta = readMeta(config, target);
  const final = (name: string) => fileSha(stagePath(config, target.target, 'final', name));
  const seen: unknown[] = [item.kind];
  if (item.kind === 'multipart') {
    for (const name of assetNames(target)) seen.push([name, final(name), meta.assets[name]?.part, meta.assets[name]?.lights]);
    // The GIF of a front view with a turn also shows the side view's art.
    seen.push(motionHash(finalScene(config, manifest, target), ''));
    if (target.compose === 'split') {
      const [base, asset] = splitRef(target.base);
      seen.push(fileSha(stagePath(config, base, 'final', asset)), meta.lights);
    }
  } else {
    for (const name of item.assets) {
      const asset = meta.assets[name];
      seen.push([name, final(name), item.kind === 'art' ? (asset?.iso ? [asset.iso, asset.anchor] : null) : item.kind === 'tiles' ? null : asset?.lights, item.kind === 'wind' ? [asset?.effects?.wind, asset?.effects?.light] : null]);
    }
  }
  return createHash('sha256').update(JSON.stringify(seen)).digest('hex').slice(0, 16);
}

type Found = { project: ProofProject; target: Target; meta: TargetMeta; entries: Entry[]; latest: number; notReady: string[] };

function collect(project: ProofProject, root: string, options: ProofOptions): Found[] {
  const { config, manifest } = project;
  const status = options.status ?? (options.targets?.length || options.packed ? 'all' : 'pending');
  const kinds = options.only ?? (options.packed ? ['multipart'] : PROOF_KINDS);
  const matches = (value: ReviewStatus | undefined) => status === 'all' || (value ?? 'pending') === status;
  return manifest
    .filter((t) => (!options.targets?.length || options.targets.includes(t.target)) && (!options.groups?.length || options.groups.includes(t.group ?? '')))
    .map((target) => {
      const meta = readMeta(config, target);
      const names = assetNames(target).filter((name) => !meta.assets[name]?.missing);
      const finals = new Map(names.map((name) => [name, stagePath(config, target.target, 'final', name)]));
      const ready = names.filter((name) => fs.existsSync(finals.get(name)!));
      const entries: Entry[] = [];
      const notReady: string[] = [];
      const add = (kind: ProofKind, assets: string[], plan?: boolean) => {
        if (!kinds.includes(kind)) return;
        const item = { kind, config: path.relative(root, config.configPath), target: target.target, assets, ...(plan ? { plan } : {}) };
        entries.push({ project, target, meta, item: { ...item, sha: shaOf(project, target, item) } });
      };
      const open = names.filter((name) => matches(meta.assets[name]?.status));
      const artKind: ProofKind = isMultipart(target) ? 'multipart' : isTileArt(target) ? 'tiles' : 'art';
      if (isMultipart(target)) {
        const plan = target.compose === 'split' && matches(meta.plan?.status);
        if (open.length || plan) {
          if (ready.length === names.length && finalScene(config, manifest, target)) add('multipart', open, plan);
          else if (kinds.includes(artKind)) notReady.push(target.target);
        }
      } else if (isTileArt(target)) {
        // The tiles are reviewed together: they fit only each other.
        if (open.length && ready.length === names.length) add('tiles', names);
        else if (open.length && kinds.includes('tiles')) notReady.push(target.target);
      } else if (target.compose === 'effect') {
        // The frames are one clip: frames of two versions do not follow each other.
        if (open.length && ready.length === names.length) add('art', names);
        else if (open.length && kinds.includes('art')) notReady.push(target.target);
      } else {
        for (const name of open) {
          if (ready.includes(name)) add('art', [name]);
          else if (kinds.includes(artKind)) notReady.push(`${target.target}/${name}`);
        }
      }
      for (const name of ready) {
        const asset = meta.assets[name]!;
        if (target.compose !== 'split' && target.compose !== 'effect' && asset.lights?.length && matches(asset.lightReview?.status)) add('lights', [name]);
      }
      for (const name of ready) if (meta.assets[name]!.effects && matches(meta.assets[name]!.effects!.status)) add('wind', [name]);
      const latest = Math.max(0, Date.parse(meta.generatedAt ?? '') || 0, ...ready.map((name) => fs.statSync(finals.get(name)!).mtimeMs));
      return { project, target, meta, entries, latest, notReady };
    });
}

/** One review, as the app lists it: what a proof number would set. */
export type ReviewItem = Omit<ProofItem, 'n' | 'config'> & {
  group?: string;
  compose: Target['compose'];
  status: ReviewStatus;
  note?: string;
  /** The final PNG of each asset of the item, in order. */
  files: { asset: string; file: string; at: number }[];
};

const WORST: ReviewStatus[] = ['rejected', 'pending', 'approved'];

/** The reviews of a project with the given status, with no board drawn. The same list as `ukiyo proof --status`. */
export function reviewItems(project: ProofProject, status: ReviewStatus | 'all' = 'pending'): { items: ReviewItem[]; notReady: string[] } {
  const found = collect(project, project.config.root, { status });
  const items = found.flatMap(({ target, meta, entries }) =>
    entries.map(({ item }): ReviewItem => {
      const states: { status?: ReviewStatus; note?: string }[] =
        item.kind === 'lights' ? item.assets.map((name) => meta.assets[name]?.lightReview ?? {}) : item.kind === 'wind' ? item.assets.map((name) => meta.assets[name]?.effects ?? {}) : [...item.assets.map((name) => meta.assets[name] ?? {}), ...(item.plan ? [meta.plan ?? {}] : [])];
      const shown = item.kind === 'multipart' ? assetNames(target).filter((name) => !meta.assets[name]?.missing) : item.assets;
      return {
        kind: item.kind,
        target: item.target,
        assets: item.assets,
        ...(item.plan ? { plan: true } : {}),
        sha: item.sha,
        group: target.group,
        compose: target.compose,
        status: WORST.find((value) => states.some((state) => (state.status ?? 'pending') === value)) ?? 'pending',
        note: states.find((state) => state.note)?.note,
        files: shown.flatMap((asset) => {
          const file = stagePath(project.config, target.target, 'final', asset);
          try {
            return [{ asset, file, at: Math.round(fs.statSync(file).mtimeMs) }];
          } catch {
            return [];
          }
        }),
      };
    }),
  );
  return { items, notReady: found.flatMap((entry) => entry.notReady) };
}

// ---- cards ----------------------------------------------------------------------------

type Numbered = Entry & { n: number };

const groupScale = (config: ResolvedConfig, target: Target, meta: TargetMeta): number => meta.finalScale ?? config.atlas.groupScale[(target as unknown as Record<string, string>)[config.atlas.groupBy] ?? 'atlas'] ?? config.atlas.scale;
const nameOf = (target: Target, asset: string): string => (assetNames(target).length === 1 && target.target === asset ? asset : `${target.target}/${asset}`);

function problems(meta: TargetMeta, note?: string): Line[] {
  const gate = blockingGate(meta);
  return [
    ...(gate ? [{ text: `gate "${gate.name}" failed: it cannot be approved`, color: COLORS.bad }] : []),
    ...meta.warnings.map((text) => ({ text, color: COLORS.bad })),
    ...(note ? [{ text: `note: ${note}`, color: COLORS.ink }] : []),
  ];
}

/** The art on its footprint: the grid cells, the pivot and the direction it faces. */
async function onGrid(file: string, iso: IsoMeta, anchor: { x: number; y: number }, cell: number): Promise<Buffer> {
  const { width = 1, height = 1 } = await sharp(file).metadata();
  const [w, d] = iso.footprint ?? [1, 1];
  const px = { x: anchor.x * width, y: anchor.y * height };
  const at = (x: number, y: number) => {
    const p = toScreen(x - w / 2, y - d / 2, cell);
    return { x: px.x + p.x, y: px.y + p.y };
  };
  const corners = [at(0, 0), at(w, 0), at(w, d), at(0, d)];
  const step = { se: [1, 0], nw: [-1, 0], sw: [0, 1], ne: [0, -1] } as const;
  const tip = iso.facing ? at(w / 2 + step[iso.facing][0] * (w / 2 + 0.4), d / 2 + step[iso.facing][1] * (d / 2 + 0.4)) : undefined;
  const pad = 4;
  const all = [...corners, ...(tip ? [tip] : []), { x: 0, y: 0 }, { x: width, y: height }];
  const left = Math.ceil(-Math.min(...all.map((p) => p.x))) + pad;
  const top = Math.ceil(-Math.min(...all.map((p) => p.y))) + pad;
  const full = { width: Math.ceil(Math.max(...all.map((p) => p.x))) + left + pad, height: Math.ceil(Math.max(...all.map((p) => p.y))) + top + pad };
  const line = (a: { x: number; y: number }, b: { x: number; y: number }, color: string, stroke: number) => `<line x1="${a.x + left}" y1="${a.y + top}" x2="${b.x + left}" y2="${b.y + top}" stroke="${color}" stroke-width="${stroke}" stroke-linecap="round"/>`;
  const thick = Math.max(1.5, full.width / 160);
  const grid = [
    ...Array.from({ length: Math.floor(w) + 1 }, (_, i) => line(at(i, 0), at(i, d), '#1d6fd8', thick)),
    ...Array.from({ length: Math.floor(d) + 1 }, (_, i) => line(at(0, i), at(w, i), '#1d6fd8', thick)),
    line(at(w, 0), at(w, d), '#1d6fd8', thick),
    line(at(0, d), at(w, d), '#1d6fd8', thick),
  ];
  const mark = [...(tip ? [line(px, tip, '#e0372c', thick * 1.5), `<circle cx="${tip.x + left}" cy="${tip.y + top}" r="${thick * 2.5}" fill="#e0372c"/>`] : []), `<circle cx="${px.x + left}" cy="${px.y + top}" r="${thick * 2}" fill="#e0372c" stroke="#ffffff" stroke-width="${thick / 2}"/>`];
  const svg = (shapes: string[]) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${full.width}" height="${full.height}">${shapes.join('')}</svg>`);
  return sharp({ create: { ...full, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([{ input: file, left, top }, { input: svg([...grid, ...mark]), left: 0, top: 0 }])
    .png()
    .toBuffer();
}

/** The frames of an effect in one row, in order. Its GIF shows the clip. */
async function effectCard({ n, project: { config }, target, meta, item }: Numbered): Promise<Card> {
  const files = item.assets.map((name) => stagePath(config, target.target, 'final', name));
  const { width = 1, height = 1 } = await sharp(files[0]!).metadata();
  const row = (paths: string[]) => sharp({ create: { width: width * paths.length, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).composite(paths.map((input, i) => ({ input, left: i * width, top: 0 }))).png().toBuffer();
  const light = target.compose === 'effect' && target.blend === 'add';
  const fps = target.compose === 'effect' ? target.fps : 12;
  const effect = meta.effect;
  return {
    n,
    title: target.target,
    status: item.assets.every((name) => meta.assets[name]?.status === 'approved') ? 'approved' : item.assets.some((name) => meta.assets[name]?.status === 'rejected') ? 'rejected' : 'pending',
    // An effect that is drawn over the scene is pale too: it was drawn on black.
    background: EFFECT_GROUND,
    pictures: [{ image: await row(files), caption: `${files.length} frames` }],
    maxZoom: 2,
    small: [],
    lines: [
      { text: `${target.kind} · ${width}×${height} px each · ${fps} fps · ${light ? 'drawn as light' : 'drawn over the scene'}` },
      ...(effect?.closure !== undefined ? [{ text: `loop: largest step ${effect.closure} times that of the image`, ...(effect.closure > 1.25 ? { color: COLORS.bad } : {}) }] : []),
      ...problems(meta, meta.assets[item.assets[0]!]?.note),
    ],
  };
}

async function artCard({ n, project: { config }, target, meta, item }: Numbered): Promise<Card> {
  const name = item.assets[0]!;
  const asset = meta.assets[name]!;
  const file = stagePath(config, target.target, 'final', name);
  const { width = 1, height = 1 } = await sharp(file).metadata();
  const scale = groupScale(config, target, meta);
  const css = [Math.max(1, Math.round(width / scale)), Math.max(1, Math.round(height / scale))] as const;
  const approved = approvedOf(config, target.target, asset);
  const pictures: Picture[] = approved && approved.sha256 !== fileSha(file) ? [{ image: approvedPath(config, target.target, 'final', name), caption: 'approved now' }, { image: file, caption: 'new' }] : [{ image: file }];
  const iso = asset.iso;
  if (iso && !iso.wall && asset.anchor) pictures.push({ image: await onGrid(file, iso, asset.anchor, iso.tile ?? cellPx(config, scale)), caption: iso.footprint ? 'footprint and pivot' : 'cell and pivot' });
  const ground = iso?.wall ? `${iso.wall} back wall, ${iso.length} cells` : [iso?.footprint ? `footprint ${iso.footprint.join('×')}` : '', iso?.facing ? `faces ${iso.facing}${iso.flip ? `, mirrored ${iso.flip}` : ''}` : ''].filter(Boolean).join(' · ');
  const small: Picture[] = [];
  const actual = css[0] <= 110 && css[1] <= 200 ? await sharp(file).resize(css[0], css[1], { fit: 'fill' }).png().toBuffer() : undefined;
  const channel = asset.tint ?? target.tint;
  const samples = (channel && config.tints[channel]?.slice(0, 4)) || [];
  const thumb = samples.length ? await sharp(file).resize(64, 64, { fit: 'inside' }).png().toBuffer() : undefined;
  for (const color of samples) small.push({ image: await tinted(thumb!, color), caption: color });
  const fit = asset.registration;
  return {
    n,
    title: nameOf(target, name),
    status: asset.status,
    background: previewBackground(config),
    pictures,
    maxZoom: 2,
    ...(actual ? { actual } : {}),
    small,
    lines: [
      { text: `${target.kind} · ${width}×${height} px · ${css[0]}×${css[1]} at 1x` },
      ...(ground ? [{ text: ground }] : []),
      ...(fit ? [{ text: `layer overlap ${fit.iou}, scale ${fit.scale}, covers ${Math.round(fit.coverage * 100)}% of the base`, ...(fit.iou < 0.8 ? { color: COLORS.bad } : {}) }] : []),
      ...problems(meta, asset.note),
    ],
  };
}

/** A texture on its own and repeated, or a tileset on a sample map with its tiles. Joins and repeated details show only when the tile repeats. */
async function tilesCard({ n, project: { config }, target, meta, item }: Numbered): Promise<Card> {
  const files = (stage: 'final' | 'approved') => item.assets.map((name) => (stage === 'final' ? stagePath(config, target.target, 'final', name) : approvedPath(config, target.target, 'final', name)));
  const png = async (raster: Parameters<typeof toSharp>[0]) => toSharp(raster).png().toBuffer();
  const show = async (paths: string[]): Promise<{ used: Buffer; parts: Buffer; size: string }> => {
    const images = await Promise.all(paths.map((file) => readRaster(file)));
    const { width, height } = images[0]!;
    const size = `${width}×${height} px`;
    if (target.compose !== 'tileset') return { used: await sharp({ create: { width: width * 3, height: height * 3, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).composite([{ input: paths[0]!, tile: true, gravity: 'northwest' }]).png().toBuffer(), parts: await png(images[0]!), size };
    return { used: await png(target.view === 'front' ? sampleFront(images, faceRows(target.height)) : sampleMap(images, target.view, target.view === 'isometric' ? height - width / 2 : 0)), parts: await png(tileBoard(images)), size };
  };
  const now = await show(files('final'));
  const records = item.assets.map((name) => approvedOf(config, target.target, meta.assets[name]));
  const changed = records.every(Boolean) && item.assets.some((name, i) => records[i]!.sha256 !== fileSha(stagePath(config, target.target, 'final', name)));
  const tileset = target.compose === 'tileset';
  const statuses = item.assets.map((name) => meta.assets[name]!.status);
  const seam = meta.assets[item.assets[0]!]!.seam;
  return {
    n,
    title: target.target,
    status: statuses.find((s) => s === 'rejected') ?? statuses.find((s) => s === 'pending') ?? 'approved',
    background: previewBackground(config),
    pictures: [
      ...(changed ? [{ image: (await show(files('approved'))).used, caption: 'approved now' }] : []),
      { image: now.used, caption: `${changed ? 'new, ' : ''}${tileset ? 'on a sample map' : 'repeated 3×3'}` },
      { image: now.parts, caption: tileset ? `the ${item.assets.length} tiles` : 'one tile' },
    ],
    lines: [
      { text: [tileset ? `${target.view} tileset` : 'texture', now.size, seam !== undefined ? `join score ${seam}` : '', item.assets.includes(BLOCK) ? 'the last tile is the raised block' : ''].filter(Boolean).join(' · ') },
      ...problems(meta, item.assets.map((name) => meta.assets[name]!.note).find(Boolean)),
    ],
  };
}

type Light = { x: number; y: number; radius: number };

/** Numbered light points: a ring at the lit region's size and a dot at its centre. */
function lightShapes(lights: Light[], place: (x: number, y: number) => [number, number], scale: number): string {
  return lights
    .map((light, i) => {
      const [x, y] = place(light.x, light.y);
      return `<circle cx="${x}" cy="${y}" r="${Math.max(4, light.radius * scale)}" fill="none" stroke="#1a1a1a" stroke-width="4"/><circle cx="${x}" cy="${y}" r="${Math.max(4, light.radius * scale)}" fill="none" stroke="#ffd400" stroke-width="2"/><circle cx="${x}" cy="${y}" r="3" fill="#ffd400" stroke="#1a1a1a"/><text x="${x + 6}" y="${y - 6}" font-family="Helvetica, Arial, sans-serif" font-size="15" font-weight="bold" fill="#ffd400" stroke="#1a1a1a" stroke-width="3" paint-order="stroke">${i + 1}</text>`;
    })
    .join('');
}

const svg = (width: number, height: number, content: string): Buffer => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${content}</svg>`);

/** The art at rest, and the same art with each moving piece in its own colour, its joint and the lights. */
async function multipartCard({ n, project: { config, manifest }, target, meta, item }: Numbered, artWidth: number, artHeight: number): Promise<Card> {
  const loaded = finalScene(config, manifest, target)!;
  const background = previewBackground(config);
  const still = await renderStill(loaded, background, artWidth, artHeight);
  const { parts, root } = loaded.scene.view;
  const base = parts.find((part) => part.id === root)!;
  const moving = parts.filter((part) => part.id !== root && part.role === 'piece' && !part.face);
  const layers: OverlayOptions[] = [{ input: await sharp({ create: { width: still.width, height: still.height, channels: 4, background: { ...parseHex(background), alpha: 0.55 } } }).png().toBuffer(), left: 0, top: 0 }];
  const marks: string[] = [];
  const legend: Line[] = [];
  for (const [i, part] of moving.entries()) {
    const color = PIECE_COLORS[i % PIECE_COLORS.length]!;
    const [x, y] = still.toPx(part.x, part.y);
    const [w, h] = [Math.max(1, Math.round(part.width * still.scale)), Math.max(1, Math.round(part.height * still.scale))];
    const mask = await sharp(loaded.art.view[part.id]!).resize(w, h, { fit: 'fill' }).ensureAlpha().extractChannel('alpha').linear(0.6).raw().toBuffer();
    const colored = await sharp({ create: { width: w, height: h, channels: 3, background: color } }).joinChannel(mask, { raw: { width: w, height: h, channels: 1 } }).png().toBuffer();
    layers.push(...clip(colored, w, h, Math.round(x), Math.round(y), still.width, still.height));
    const [jx, jy] = still.toPx(part.x + part.joint.x, part.y + part.joint.y);
    marks.push(`<circle cx="${jx}" cy="${jy}" r="6" fill="#ffffff" stroke="#1a1a1a"/><circle cx="${jx}" cy="${jy}" r="4" fill="${color}"/>`);
    const material = target.compose === 'split' ? target.pieces.find((p) => p.id === part.id)?.material : undefined;
    const facts = [part.id, material, part.parent && part.parent !== root ? `on ${part.parent}` : '', part.rest ? `${part.rest.kind} ${[...new Set(part.rest.amount)].join('–')}` : ''];
    legend.push({ text: `● ${facts.filter(Boolean).join(' · ')}`, color });
  }
  const lights = target.compose === 'split' ? (meta.lights ?? []) : [];
  marks.push(lightShapes(lights, (x, y) => still.toPx(x, y), still.scale));
  layers.push({ input: svg(still.width, still.height, marks.join('')), left: 0, top: 0 });
  const pieces = await sharp(still.png).composite(layers).png().toBuffer();
  // The card shows the review that is the furthest from approved, over the plan and every output.
  const reviews = [...(target.compose === 'split' ? [meta.plan?.status ?? 'pending'] : []), ...assetNames(target).filter((name) => !meta.assets[name]?.missing).map((name) => meta.assets[name]!.status)];
  const review = reviews.find((s) => s === 'rejected') ?? reviews.find((s) => s === 'pending') ?? 'approved';
  const counts = item.assets.length ? `${item.assets.length} output${item.assets.length === 1 ? '' : 's'}` : '';
  return {
    n,
    title: target.target,
    status: review,
    background,
    pictures: [{ image: still.png, caption: 'at rest' }, { image: pieces, caption: lights.length ? 'pieces, joints, lights' : 'pieces, joints' }],
    legend,
    lines: [
      { text: [target.compose, `${base.width}×${base.height} px`, [item.plan ? 'part plan' : '', counts].filter(Boolean).join(' and ')].join(' · ') },
      ...(lights.length ? [{ text: `lights: ${lights.map((l, i) => `${i + 1}${l.piece ? ` on ${l.piece}` : ''}`).join(', ')}` }] : []),
      ...problems(meta, meta.plan?.note ?? item.assets.map((a) => meta.assets[a]?.note).find(Boolean)),
    ],
  };
}

/** A layer cut to the canvas. `sharp` refuses one that is larger than it. */
function clip(input: Buffer, w: number, h: number, x: number, y: number, width: number, height: number): OverlayOptions[] {
  if (x >= width || y >= height || x + w <= 0 || y + h <= 0) return [];
  // An offset outside the canvas is allowed while the layer is not larger than the canvas.
  return w <= width && h <= height ? [{ input, left: x, top: y }] : [];
}

async function lightsCard({ n, project: { config }, target, meta, item }: Numbered, artWidth: number, artHeight: number): Promise<Card> {
  const name = item.assets[0]!;
  const asset = meta.assets[name]!;
  const file = stagePath(config, target.target, 'final', name);
  const info = await sharp(file).metadata();
  const scale = Math.min(2, artWidth / info.width!, artHeight / info.height!);
  const [w, h] = [Math.max(1, Math.round(info.width! * scale)), Math.max(1, Math.round(info.height! * scale))];
  const image = await sharp(await sharp(file).resize(w, h, { fit: 'fill' }).png().toBuffer()).composite([{ input: svg(w, h, lightShapes(asset.lights!, (x, y) => [x * scale, y * scale], scale)), left: 0, top: 0 }]).png().toBuffer();
  return {
    n,
    title: nameOf(target, name),
    status: asset.lightReview?.status ?? 'pending',
    background: previewBackground(config),
    pictures: [{ image }],
    lines: [{ text: `${asset.lights!.length} light point${asset.lights!.length === 1 ? '' : 's'}` }, ...(asset.lightReview?.note ? [{ text: `note: ${asset.lightReview.note}`, color: COLORS.ink }] : [])],
  };
}

function windCard({ n, project: { config }, target, meta, item }: Numbered): Card {
  const name = item.assets[0]!;
  const effects = meta.assets[name]!.effects!;
  return {
    n,
    title: nameOf(target, name),
    status: effects.status,
    background: previewBackground(config),
    pictures: [{ image: stagePath(config, target.target, 'final', name) }],
    lines: [
      { text: `wind: ${effects.wind === 'none' ? 'none' : effects.wind.join(', ')}`, color: COLORS.ink },
      { text: `light: ${effects.light}${effects.light === 'art' ? ` (${effects.lights} point${effects.lights === 1 ? '' : 's'})` : ''}`, color: COLORS.ink },
      { text: effects.why },
      ...(effects.note ? [{ text: `note: ${effects.note}`, color: COLORS.ink }] : []),
    ],
  };
}

// ---- details and combinations -----------------------------------------------------------

async function rawWithBoxes(file: string, meta: TargetMeta): Promise<Buffer> {
  const info = await sharp(file).metadata();
  const scale = Math.min(1, 1500 / info.width!, 1100 / info.height!);
  const [w, h] = [Math.round(info.width! * scale), Math.round(info.height! * scale)];
  const boxes = Object.values(meta.assets).flatMap((asset) => {
    const b = asset.sourceBox;
    if (!b) return [];
    const [x, y] = [b.x * scale, b.y * scale];
    return [`<rect x="${x}" y="${y}" width="${b.width * scale}" height="${b.height * scale}" fill="none" stroke="${COLORS.bad}" stroke-width="3"/><text x="${x + 4}" y="${y + 18}" font-family="Helvetica, Arial, sans-serif" font-size="16" font-weight="bold" fill="${COLORS.bad}" stroke="#ffffff" stroke-width="4" paint-order="stroke">${escapeXml(asset.name)}</text>`];
  });
  return sharp(await sharp(file).resize(w, h, { fit: 'fill' }).png().toBuffer()).composite([{ input: svg(w, h, boxes.join('')), left: 0, top: 0 }]).png().toBuffer();
}

/** The generated image with its cut boxes, the joint check, the references, and every warning in full. */
async function detailCards({ config }: ProofProject, target: Target, meta: TargetMeta): Promise<Card[]> {
  const background = previewBackground(config);
  const cards: Card[] = [];
  const raw = rawPath(config, target.target);
  const gate = blockingGate(meta);
  const facts: Line[] = [...meta.warnings.map((text) => ({ text, color: COLORS.bad })), ...(gate ? [{ text: `gate "${gate.name}": ${gate.output.trim() || 'failed'}`, color: COLORS.bad }] : [])];
  if (fs.existsSync(raw)) {
    const found = meta.expected ? `found ${meta.detected ?? '?'} of ${meta.expected}` : 'generated image';
    cards.push({ title: 'raw.png and its cut boxes', background: '#e4e4e7', pictures: [{ image: await rawWithBoxes(raw, meta) }], lines: [{ text: found }, ...facts] });
  } else if (gate) {
    const first = assetNames(target).map((name) => stagePath(config, target.target, 'final', name)).find((file) => fs.existsSync(file));
    cards.push({ title: 'failed gate', background, pictures: first ? [{ image: first }] : [], lines: facts });
  }
  const joints = path.join(targetDir(config, target.target), 'registered', 'joints.png');
  if (target.compose === 'puppet' && fs.existsSync(joints)) {
    cards.push({ title: 'joint check', background, pictures: [{ image: joints }], lines: [{ text: 'Approved character, rest pose, then the limbs turned each way. Look for gaps at the joints.' }] });
  }
  const references = new Map([...(meta.references ?? []), ...Object.values(meta.assets).flatMap((a: AssetMeta) => a.references ?? [])].map((r) => [r.path, r]));
  for (const r of references.values()) {
    const file = path.resolve(config.root, r.path);
    // A meta.json path outside the project is not read.
    if (!file.startsWith(config.root + path.sep) || !/\.(png|jpe?g|webp)$/i.test(file) || !fs.existsSync(file)) continue;
    const changed = r.sha256 && fileSha(file) !== r.sha256;
    // A damaged reference must not stop the proof, so it is decoded here.
    const image = await sharp(file).resize(800, 800, { fit: 'inside', withoutEnlargement: true }).png().toBuffer().catch(() => undefined);
    cards.push({ title: `reference: ${r.role}`, background, pictures: image ? [{ image }] : [], lines: [{ text: r.id ?? r.path }, ...(image ? [] : [{ text: 'the file is not a readable image', color: COLORS.bad }]), ...(changed ? [{ text: 'the file changed after the call', color: COLORS.bad }] : [])] });
  }
  return cards;
}

/** Layers drawn together on their base. The same art always gives the same 12 combinations. */
async function comboCards({ config, manifest }: ProofProject, base: string, layers: Target[]): Promise<Card[]> {
  const [baseName, baseAsset] = splitRef(base);
  const baseTarget = manifest.find((t) => t.target === baseName);
  const baseFile = stagePath(config, baseName, 'final', baseAsset);
  if (!baseTarget || !fs.existsSync(baseFile)) return [];
  const baseMeta = readMeta(config, baseTarget).assets[baseAsset];
  const families = layers.flatMap((target) => {
    if (target.compose !== 'layer') return [];
    const meta = readMeta(config, target);
    const options = target.layers.filter((l) => (l.base ?? target.base) === base && fs.existsSync(stagePath(config, target.target, 'final', l.id))).map((l) => meta.assets[l.id]!);
    return options.length ? [{ target, options }] : [];
  });
  if (!families.length) return [];
  const total = Math.min(12, families.reduce((sum, f) => sum * (f.options.length + 1), 1));
  const cards: Card[] = [];
  for (let n = 0; n < total; n += 1) {
    const colors: Record<string, string | undefined> = {};
    const colorOf = (channel: string | undefined) => (channel ? (colors[channel] ??= config.tints[channel]?.[(n + Object.keys(colors).length) % config.tints[channel]!.length]) : undefined);
    const channel = baseMeta?.tint ?? baseTarget.tint;
    const stack = [{ file: baseFile, label: baseAsset, anchor: baseMeta?.anchor, order: 0, color: colorOf(channel) }];
    let rest = n;
    for (const { target, options } of families) {
      const pick = (rest + 1) % (options.length + 1);
      rest = Math.floor(rest / (options.length + 1));
      const asset = pick ? options[pick - 1] : undefined;
      if (asset) stack.push({ file: stagePath(config, target.target, 'final', asset.name), label: asset.name, anchor: asset.anchor, order: target.compose === 'layer' ? (target.order ?? 0) : 0, color: colorOf(asset.tint ?? target.tint) });
    }
    stack.sort((a, b) => a.order - b.order);
    const placed = await Promise.all(stack.map(async (s) => {
      const { width = 1, height = 1 } = await sharp(s.file).metadata();
      const anchor = s.anchor ?? { x: 0.5, y: 1 };
      return { ...s, width, height, ax: anchor.x * width, ay: anchor.y * height, image: s.color ? await tinted(s.file, s.color) : s.file };
    }));
    const [left, top] = [Math.max(...placed.map((s) => s.ax)), Math.max(...placed.map((s) => s.ay))];
    const [width, height] = [Math.ceil(left + Math.max(...placed.map((s) => s.width - s.ax))) + 1, Math.ceil(top + Math.max(...placed.map((s) => s.height - s.ay))) + 1];
    const image = await sharp({ create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).composite(placed.map((s) => ({ input: s.image, left: Math.round(left - s.ax), top: Math.round(top - s.ay) }))).png().toBuffer();
    cards.push({ title: stack.filter((s) => s.label !== baseAsset).map((s) => s.label).join(' + ') || baseAsset, background: previewBackground(config), pictures: [{ image }], maxZoom: 2, lines: [{ text: [...new Set(stack.map((s) => s.color).filter(Boolean))].join(', ') || 'no tint' }] });
  }
  return cards;
}

/** The art of a packed target, cut from its atlas. */
async function packedArt(config: ResolvedConfig, target: Target): Promise<SceneArt<ArtSource> | undefined> {
  const packed = packedScene(config, target);
  if (!packed) return undefined;
  const cut = async (rects: typeof packed.art.view) => Object.fromEntries(await Promise.all(Object.entries(rects).map(async ([id, r]) => [id, await sharp(packed.image).extract({ left: r.x, top: r.y, width: r.w, height: r.h }).png().toBuffer()] as const)));
  return { scene: packed.scene, art: { view: await cut(packed.art.view), side: await cut(packed.art.side) } };
}

// ---- writing a proof ----------------------------------------------------------------------

const LAYOUT: Record<ProofKind, { title: string; columns: number; rows: number; artHeight: number }> = {
  art: { title: 'Art', columns: 4, rows: 3, artHeight: 240 },
  tiles: { title: 'Textures and tiles', columns: 2, rows: 2, artHeight: 400 },
  multipart: { title: 'Moving art', columns: 2, rows: 3, artHeight: 320 },
  lights: { title: 'Light points', columns: 4, rows: 3, artHeight: 260 },
  wind: { title: 'Wind and light', columns: 4, rows: 3, artHeight: 180 },
};

/** Runs `task` on every entry, at most `size` at a time. The results keep their order. */
async function pool<T, R>(entries: readonly T[], size: number, task: (entry: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, entries.length) }, async () => {
    while (next < entries.length) {
      const i = next++;
      out[i] = await task(entries[i]!);
    }
  }));
  return out;
}

const isId = (name: string): boolean => /^[1-9]\d*$/.test(name);

/** Makes the folder of the next proof. Removes the oldest ones, so that `KEEP` stay. */
function newProofDir(root: string): { id: number; dir: string } {
  fs.mkdirSync(root, { recursive: true });
  // The folder ignores itself, so no project has to change its own .gitignore.
  fs.writeFileSync(path.join(root, '.gitignore'), '*\n');
  const ids = fs.readdirSync(root).filter(isId).map(Number).sort((a, b) => a - b);
  for (let id = (ids.at(-1) ?? 0) + 1; ; id += 1) {
    const dir = path.join(root, String(id));
    try {
      fs.mkdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw error;
    }
    for (const old of ids.slice(0, Math.max(0, ids.length - KEEP + 1))) {
      if (fs.existsSync(path.join(root, String(old), 'proof.json'))) fs.rmSync(path.join(root, String(old)), { recursive: true, force: true });
    }
    return { id, dir };
  }
}

/** Draws a proof. The first project is the one the command runs in; the proof is saved there. */
export async function makeProof(projects: ProofProject[], options: ProofOptions = {}): Promise<ProofResult> {
  const main = projects[0]!.config;
  for (const name of options.targets ?? []) if (!projects.some((p) => p.manifest.some((t) => t.target === name))) throw new Error(`Unknown target "${name}"`);
  for (const name of options.groups ?? []) if (!projects.some((p) => p.manifest.some((t) => t.group === name))) throw new Error(`Unknown group "${name}"`);
  const found = projects.flatMap((project) => collect(project, main.root, options));
  const notReady = found.flatMap((f) => f.notReady);
  const limit = options.limit || Infinity;
  const chosen: Entry[] = [];
  let hidden = 0;
  let full = false;
  // Newest first. A target stays whole, so a board never shows half of a strip.
  for (const { entries } of found.filter((f) => f.entries.length).sort((a, b) => b.latest - a.latest)) {
    full ||= chosen.length > 0 && chosen.length + entries.length > limit;
    if (full) hidden += entries.length;
    else chosen.push(...entries);
  }
  // A named target with no final yet still shows its generated image and cut boxes.
  const early = options.targets?.length ? found.filter((f) => f.notReady.length && !f.entries.length && fs.existsSync(rawPath(f.project.config, f.target.target))) : [];
  if (!chosen.length && !early.length) return { hidden, notReady };

  const numbered: Numbered[] = PROOF_KINDS.flatMap((kind) => chosen.filter((e) => e.item.kind === kind)).map((entry, i) => ({ ...entry, n: i + 1 }));
  const { id, dir } = newProofDir(proofsDir(main));
  try {
    const several = new Set(numbered.map((e) => e.project)).size > 1;
    const label = (project: ProofProject) => (several ? `${project.config.project.name}: ` : '');
    const boards: { file: string; draw: () => Promise<void> }[] = [];
    for (const kind of PROOF_KINDS) {
      const entries = numbered.filter((e) => e.item.kind === kind);
      const { title, columns, rows, artHeight } = LAYOUT[kind];
      const size = columns * rows;
      const pages = Math.ceil(entries.length / size);
      for (let page = 0; page < pages; page += 1) {
        const part = entries.slice(page * size, (page + 1) * size);
        const file = `${kind}-${page + 1}.png`;
        boards.push({
          file,
          draw: async () => {
            const cards = await pool(part, 4, async (e) => {
              const card = kind === 'art' ? await (e.target.compose === 'effect' ? effectCard(e) : artCard(e)) : kind === 'tiles' ? await tilesCard(e) : kind === 'multipart' ? await multipartCard(e, 350, artHeight - 40) : kind === 'lights' ? await lightsCard(e, 340, artHeight - 16) : windCard(e);
              return { ...card, title: `${label(e.project)}${card.title}` };
            });
            await drawBoard({ title: `${title}: ${part[0]!.n}${part.length > 1 ? `–${part.at(-1)!.n}` : ''}`, subtitle: `${several ? 'ukiyo' : part[0]!.project.config.project.name} · proof ${id}${pages > 1 ? ` · page ${page + 1} of ${pages}` : ''}`, columns, artHeight, cards }, path.join(dir, file));
          },
        });
      }
    }
    for (const { draw } of boards) await draw();

    const files = boards.map((b) => b.file);
    const targets = [...new Map(numbered.filter((e) => e.item.kind === 'art' || e.item.kind === 'tiles' || e.item.kind === 'multipart').map((e) => [e.target, e])).values()];
    const gifs = await pool(targets, 4, async (e) => {
      const { config, manifest } = e.project;
      const numbers = numbered.filter((x) => x.target === e.target && x.item.kind === e.item.kind).map((x) => x.n);
      const name = `${numbers.length > 1 ? `${numbers[0]}-${numbers.at(-1)}` : numbers[0]}-${e.target.target}`;
      const background = previewBackground(config);
      const made: string[] = [];
      const write = (file: string, gif: Buffer | undefined) => {
        if (!gif) return;
        fs.writeFileSync(path.join(dir, file), gif);
        made.push(file);
      };
      if (e.target.compose === 'strip') {
        const frames = assetNames(e.target).flatMap((frame) => {
          const file = stagePath(config, e.target.target, 'final', frame);
          const asset = e.meta.assets[frame]!;
          return fs.existsSync(file) && asset.width && asset.height ? [{ file, label: frame, width: asset.width, height: asset.height, anchor: asset.anchor ?? { x: 0.5, y: 1 } }] : [];
        });
        if (frames.length > 1) write(`${name}.gif`, await renderStrip(frames, background, e.target.fps));
      }
      if (e.target.particles) {
        const sprites = assetNames(e.target).map((asset) => stagePath(config, e.target.target, 'final', asset)).filter((file) => fs.existsSync(file));
        const emitter = emitterOf({ ...e.target.particles, ...(e.target.particles.blend === undefined && e.target.compose === 'effect' ? { blend: e.target.blend } : {}) });
        if (sprites.length) write(`${name}-particles.gif`, await renderParticles(emitter, sprites, emitter.blend === 'add' ? EFFECT_GROUND : background));
      }
      if (e.target.compose === 'texture' && e.target.animate) {
        const file = stagePath(config, e.target.target, 'final', e.target.target);
        if (fs.existsSync(file)) {
          // The loop on 3 x 3 tiles, so a frame that does not repeat shows.
          const tile = await readRaster(file);
          const frames = await Promise.all(surfaceFrames(tile, e.target.animate).map((frame) => toSharp(frame).png().toBuffer()));
          write(`${name}.gif`, await renderLoop(frames, background, (e.target.animate.frames * 1000) / e.target.animate.periodMs, 3));
        }
      }
      if (e.target.compose === 'effect') {
        const frames = assetNames(e.target).map((frame) => stagePath(config, e.target.target, 'final', frame)).filter((file) => fs.existsSync(file));
        // Light shows on a dark ground. A clip that plays once is shown again and again.
        if (frames.length > 1) write(`${name}.gif`, await renderLoop(frames, EFFECT_GROUND, e.target.fps));
      }
      if (isMultipart(e.target)) {
        const loaded = finalScene(config, manifest, e.target)!;
        const current = motionGifPath(config, e.target.target);
        const same = fs.existsSync(current) && e.meta.motion === motionHash(loaded, background);
        write(`${name}.gif`, same ? fs.readFileSync(current) : (await renderMotion(loaded, background))?.gif);
        const packed = options.packed ? await packedArt(config, e.target) : undefined;
        if (packed) write(`${name}-packed.gif`, (await renderMotion(packed, background))?.gif);
      }
      return made;
    });
    files.push(...gifs.flat());

    for (const e of targets) {
      const needed = options.details || e.meta.warnings.length > 0 || blockingGate(e.meta) || e.target.compose === 'puppet';
      const cards = needed ? await detailCards(e.project, e.target, e.meta) : [];
      if (!cards.length) continue;
      const file = `details-${numbered.find((x) => x.target === e.target)!.n}-${e.target.target}.png`;
      await drawBoard({ title: `${label(e.project)}${e.target.target}`, subtitle: `details · proof ${id}`, columns: 2, artHeight: 420, cards }, path.join(dir, file));
      files.push(file);
    }

    for (const { project, target, meta } of early) {
      const file = `details-${projects.indexOf(project) ? `${projects.indexOf(project) + 1}-` : ''}${target.target}.png`;
      await drawBoard({ title: `${label(project)}${target.target}`, subtitle: `details · proof ${id}`, columns: 2, artHeight: 420, cards: await detailCards(project, target, meta) }, path.join(dir, file));
      files.push(file);
    }

    for (const project of new Set(targets.map((e) => e.project))) {
      const layers = project.manifest.filter((t) => t.compose === 'layer');
      const shown = new Set(targets.filter((e) => e.project === project).map((e) => e.target.target));
      const bases = new Set(layers.flatMap((t) => (t.compose === 'layer' ? t.layers.map((l) => l.base ?? t.base).filter((base) => shown.has(t.target) || shown.has(base.split('/')[0]!)) : [])));
      for (const base of bases) {
        const cards = await comboCards(project, base, layers);
        if (!cards.length) continue;
        const file = `combinations-${projects.indexOf(project) ? `${projects.indexOf(project) + 1}-` : ''}${base.replace('/', '-')}.png`;
        await drawBoard({ title: `${label(project)}Layers on ${base}`, subtitle: `proof ${id}`, columns: 4, artHeight: 240, cards }, path.join(dir, file));
        files.push(file);
      }
    }
    const proof: Proof = { id, at: new Date().toISOString(), items: numbered.map(({ n, item }) => ({ n, ...item })), files };
    fs.writeFileSync(path.join(dir, 'proof.json'), `${JSON.stringify(proof, null, 2)}\n`);
    return { proof, dir, hidden, notReady };
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// ---- reviewing by number --------------------------------------------------------------------

/** "3", "2-5", "1,4" and "all", as the numbers of a proof. */
export function parseNumbers(values: string[], count: number): number[] {
  const out = new Set<number>();
  for (const value of values.flatMap((v) => v.split(',')).map((v) => v.trim()).filter(Boolean)) {
    if (value === 'all') {
      for (let n = 1; n <= count; n += 1) out.add(n);
      continue;
    }
    const match = /^(\d+)(?:-(\d+))?$/.exec(value);
    const [from, to] = match ? [Number(match[1]), Number(match[2] ?? match[1])] : [0, 0];
    if (from < 1 || to < from || to > count) throw new Error(`"${value}" is not a number of this proof (1 to ${count})`);
    for (let n = from; n <= to; n += 1) out.add(n);
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * Records the review of numbers of a proof. Every number is checked first: when
 * one of them shows art that has changed, or cannot be approved, nothing is
 * written. Returns one line per number, and the side effects.
 */
export function reviewProof(main: ResolvedConfig, id: string, change: { numbers: string[]; except?: string[]; status: ReviewStatus; note?: string }): string[] {
  const file = path.join(proofsDir(main), id, 'proof.json');
  if (!isId(id) || !fs.existsSync(file)) throw new Error(`No proof ${id} in ${path.relative(process.cwd(), proofsDir(main)) || '.'}. Run \`ukiyo proof\`.`);
  const proof = JSON.parse(fs.readFileSync(file, 'utf8')) as Proof;
  if (!change.numbers.length) throw new Error('Give the numbers to review, or "all"');
  const except = parseNumbers(change.except ?? [], proof.items.length);
  const numbers = parseNumbers(change.numbers, proof.items.length).filter((n) => !except.includes(n));
  if (!numbers.length) throw new Error('No number is left to review');
  const projects = new Map<string, ProofProject>();
  const chosen = numbers.map((n) => {
    const item = proof.items[n - 1]!;
    let project = projects.get(item.config);
    if (!project) {
      const config = loadConfig(path.resolve(main.root, item.config));
      project = { config, manifest: loadManifest(config.manifestPath) };
      projects.set(item.config, project);
    }
    return { item, project, target: project.manifest.find((t) => t.target === item.target) };
  });
  const refused = chosen.flatMap(({ item, project, target }) => {
    const name = `${item.n} (${item.target}${item.assets.length === 1 && item.assets[0] !== item.target ? `/${item.assets[0]}` : ''})`;
    if (!target) return [`${name}: the manifest has no such target now`];
    if (shaOf(project, target, item) !== item.sha) return [`${name}: it changed after the proof`];
    const present = readMeta(project.config, target).assets;
    const gone = item.assets.filter((asset) => !assetNames(target).includes(asset) || present[asset]?.missing);
    if (gone.length) return [`${name}: the target has no such asset now`];
    const problem = change.status === 'approved' && item.assets.length && (item.kind === 'art' || item.kind === 'tiles' || item.kind === 'multipart') ? approvalProblem(project.config, target, item.assets) : undefined;
    return problem ? [`${name}: ${problem}`] : [];
  });
  if (refused.length) throw new Error(`Nothing was recorded. ${refused.join('\n')}\nRun \`ukiyo proof\` again for art that changed, or leave these numbers out.`);
  const lines: string[] = [];
  for (const { item, project, target } of chosen) {
    const { config, manifest } = project;
    const review = { target: item.target, status: change.status, note: change.note };
    const parts: string[] = [];
    if (item.kind === 'lights') for (const asset of item.assets) applyLightsChange(config, manifest, { ...review, asset });
    else if (item.kind === 'wind') for (const asset of item.assets) applyEffectsChange(config, manifest, { ...review, asset });
    else {
      if (item.plan) {
        applyPlanChange(config, manifest, review);
        parts.push('part plan');
      }
      if (item.assets.length) {
        const { lines: effects } = reviewAssets(config, manifest, { ...review, assets: item.assets });
        if (item.kind === 'multipart') parts.push(`${item.assets.length} output${item.assets.length === 1 ? '' : 's'}`);
        lines.push(...effects.map((line) => `  ${item.target}: ${line}`));
      }
    }
    const what = item.kind === 'tiles' || target?.compose === 'effect' ? item.target : item.kind === 'multipart' ? `${item.target} (${parts.join(', ')})` : `${nameOf(target!, item.assets[0]!)}${item.kind === 'art' ? '' : item.kind === 'lights' ? ' (light points)' : ' (wind and light)'}`;
    lines.push(`${change.status.padEnd(8)} ${item.n}. ${what}`);
  }
  return lines;
}
