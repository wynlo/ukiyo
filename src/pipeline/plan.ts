import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { assetNames, type Target } from '../manifest.js';
import { readMeta, stagePath, targetDir, writeMeta, type Complexity, type EffectsReview } from '../meta.js';
import { readRaster, type Raster } from '../ops/raster.js';
import { templatesFor } from '../prompt/compose.js';
import { measureComplexity } from '../ops/complexity.js';
import { planPieces, type KeptPiece, type Label } from '../ops/plan.js';
import { RateLimitError } from '../providers/index.js';
import { clearStale, fileSha } from '../approved.js';
import type { Core } from './core.js';
import type { LightsSteps } from './lights.js';
import type { PlanRow } from './types.js';

export type PlanSteps = ReturnType<typeof createPlanSteps>;

/** `ukiyo plan`. */
export function createPlanSteps(core: Core, lights: LightsSteps) {
  const { config, emit, pick, groupOf, provider, withRetry, failure, pause, scaleFor, byName } = core;
  const { proposeEffects } = lights;

  // ---- plan ------------------------------------------------------------------------

  /**
   * The base on a plain ground with a grid over it, for the model. Lines every
   * tenth of the width and height, labelled 0.1 … 0.9: the model answers in
   * those fractions, which it reads far more reliably than pixels.
   */
  const gridImage = async (file: string, out: string): Promise<void> => {
    const m = await sharp(file).metadata();
    const w = m.width ?? 1;
    const h = m.height ?? 1;
    const k = 1024 / Math.max(w, h);
    const W = Math.round(w * k);
    const H = Math.round(h * k);
    let svg = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">`;
    for (let i = 1; i < 10; i += 1) {
      const x = (W * i) / 10;
      const y = (H * i) / 10;
      svg += `<line x1="${x}" y1="0" x2="${x}" y2="${H}" stroke="#0004" stroke-width="1"/><text x="${x + 2}" y="14" font-size="13" font-family="Helvetica" fill="#000">${(i / 10).toFixed(1)}</text>`;
      svg += `<line x1="0" y1="${y}" x2="${W}" y2="${y}" stroke="#0004" stroke-width="1"/><text x="2" y="${y - 3}" font-size="13" font-family="Helvetica" fill="#000">${(i / 10).toFixed(1)}</text>`;
    }
    svg += '</svg>';
    const art = await sharp(file).resize(W, H).png().toBuffer();
    fs.mkdirSync(path.dirname(out), { recursive: true });
    await sharp({ create: { width: W, height: H, channels: 4, background: '#b8d4c6' } }).composite([{ input: art }, { input: Buffer.from(svg) }]).png().toFile(out);
  };

  /** Labels in fractions of the image, to base px. */
  const toPixels = (labels: Label[], w: number, h: number): Label[] =>
    labels.map((l) => ({
      ...l,
      box: [l.box[0] * w, l.box[1] * h, l.box[2] * w, l.box[3] * h],
      seed: [l.seed[0] * w, l.seed[1] * h],
    }));

  /** Pull the first JSON object out of a model's answer. */
  const parseLabels = (text: string): Label[] => {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end < start) throw new Error(`no JSON in the answer: ${text.slice(0, 200)}`);
    const parsed = JSON.parse(text.slice(start, end + 1)) as { parts?: Label[] };
    return (parsed.parts ?? []).filter((p) => p && typeof p.label === 'string' && Array.isArray(p.box) && p.box.length === 4 && Array.isArray(p.seed) && p.seed.length === 2);
  };

  /**
   * Score every sheet and single asset whose kind has a rule in `rig.kinds`,
   * and write a `split` plan into the manifest for each one at or above its
   * threshold. The model labels the moving pieces by material once; the
   * labels are cached in `<split>/plan-labels.json`, so a re-run gives the
   * same plan. A target with `plan.locked` is kept as it is, and so is every
   * piece with `locked: true`.
   */
  /**
   * The name of a new split of `<target>/<asset>`: `<prefix><asset>`, or
   * `<prefix><target>-<asset>` when that name is taken by another target
   * (the same asset name on another sheet).
   */
  const newSplitName = (raw: Record<string, unknown>[], updates: { entry: Record<string, unknown> }[], target: string, asset: string): string => {
    const taken = (name: string) => raw.some((t) => t.target === name) || updates.some((u) => u.entry.target === name);
    const prefix = config.rig!.prefix;
    for (const name of [`${prefix}${asset}`, `${prefix}${target}-${asset}`]) if (!taken(name)) return name;
    let n = 2;
    while (taken(`${prefix}${target}-${asset}-${n}`)) n += 1;
    return `${prefix}${target}-${asset}-${n}`;
  };

  const plan = async (names?: string[], opts: { relabel?: boolean; dry?: boolean; scoreOnly?: boolean; ignoreLocks?: boolean; labelAll?: boolean } = {}): Promise<PlanRow[]> => {
    const rig = config.rig;
    if (!rig) throw new Error('ukiyo.json has no `rig` section; add materials, kinds and score weights first (see the manifest reference, "Multipart rules")');
    const rows: PlanRow[] = [];
    const raw = JSON.parse(fs.readFileSync(config.manifestPath, 'utf8')) as Record<string, unknown>[];
    const updates: { entry: Record<string, unknown>; after: string }[] = [];
    const candidates = pick(names).filter((t) => (t.compose === 'sheet' || t.compose === 'single') && rig.kinds[t.kind] && (!rig.groups || rig.groups.includes(groupOf(t))));
    // Score everything first; plan in order of priority: triggered or above threshold, then by score.
    const queue: { target: Target; asset: string; file: string; base: Raster; complexity: Complexity; trigger: string | null; effects: EffectsReview }[] = [];
    for (const target of candidates) {
      const meta = readMeta(config, target);
      for (const asset of assetNames(target)) {
        const file = stagePath(config, target.target, 'final', asset);
        if (!fs.existsSync(file) || rig.exclude.some((e) => new RegExp(e, 'i').test(`${target.target}/${asset}`))) continue;
        const base = await readRaster(file);
        const complexity = await measureComplexity(base, rig);
        meta.assets[asset] = { ...(meta.assets[asset] ?? { name: asset, status: 'pending' }), complexity };
        const words = [target.target, asset, target.compose === 'sheet' ? (target.assets[assetNames(target).indexOf(asset)] ?? '') : target.compose === 'tileset' || target.compose === 'iso-wall' ? '' : target.subject].join(' ');
        const hit = rig.triggers.find((t) => new RegExp(t.match, 'i').test(words));
        // The wind and light pass runs on every sprite the rules cover, planned or not.
        const effects = proposeEffects(target, asset, file, base, meta.assets[asset], words, opts.relabel);
        if (!opts.dry) meta.assets[asset] = { ...meta.assets[asset]!, effects };
        queue.push({ target, asset, file, base, complexity, trigger: hit ? hit.match : null, effects });
      }
      writeMeta(config, meta);
    }
    // Backdrops and strips are never split, but the wind moves them and they give light: they get the same pass.
    // One with nothing to report gets no review.
    for (const target of pick(names).filter((t) => (t.compose === 'backdrop' || t.compose === 'strip') && (!rig.groups || rig.groups.includes(groupOf(t))))) {
      const meta = readMeta(config, target);
      let changed = false;
      for (const asset of assetNames(target)) {
        const file = stagePath(config, target.target, 'final', asset);
        if (!fs.existsSync(file) || rig.exclude.some((e) => new RegExp(e, 'i').test(`${target.target}/${asset}`))) continue;
        const effects = proposeEffects(target, asset, file, await readRaster(file), meta.assets[asset], [target.target, asset, 'subject' in target ? target.subject : undefined].join(' '), opts.relabel);
        if (effects.wind === 'none' && effects.light === 'none' && effects.lit === 0) {
          // The art changed and has no wind or light now: the review of the old art goes.
          if (!opts.dry && meta.assets[asset]?.effects) {
            delete meta.assets[asset]!.effects;
            changed = true;
          }
          continue;
        }
        rows.push({ target: target.target, asset, score: 0, threshold: 0, action: 'wind and light only', effects: `wind ${effects.wind === 'none' ? 'none' : effects.wind.join('+')}, light ${effects.light} [${effects.status}]` });
        if (opts.dry || !meta.assets[asset]) continue;
        meta.assets[asset] = { ...meta.assets[asset]!, effects };
        changed = true;
      }
      if (changed) writeMeta(config, meta);
    }
    const due = (q: (typeof queue)[number]) => Boolean(q.trigger) || q.complexity.score >= rig.kinds[q.target.kind]!.threshold || Boolean(opts.labelAll);
    queue.sort((a, b) => Number(due(b)) - Number(due(a)) || b.complexity.score - a.complexity.score);
    for (const { target, asset, file, base, complexity, trigger, effects } of queue) {
      let still: boolean | undefined;
      const rule = rig.kinds[target.kind]!;
      try {
        const ref = `${target.target}/${asset}`;
        const summary = `wind ${effects.wind === 'none' ? 'none' : effects.wind.join('+')}, light ${effects.light}${effects.lit && effects.light === 'none' ? ` (${effects.lit} lit-looking)` : ''} [${effects.status}]`;
        const row: PlanRow = { target: target.target, asset, score: complexity.score, threshold: rule.threshold, action: '', effects: summary, ...(trigger ? { trigger } : {}) };
        rows.push(row);
        if (!trigger && complexity.score < rule.threshold && !opts.labelAll) {
          row.action = 'below threshold';
          continue;
        }
        const existingIndex = raw.findIndex((t) => t.compose === 'split' && t.base === ref);
        const existing = existingIndex >= 0 ? (raw[existingIndex] as Record<string, any>) : null;
        if (opts.scoreOnly) {
          row.action = existingIndex >= 0 ? `has ${String(raw[existingIndex]!.target)}` : 'needs a plan';
          continue;
        }
        if (existing?.plan?.locked && !opts.ignoreLocks) {
          row.action = `locked (${existing.target})`;
          row.pieces = (existing.pieces as { id: string }[]).map((p) => p.id);
          continue;
        }
        const splitName = (existing?.target as string | undefined) ?? newSplitName(raw, updates, target.target, asset);
        const dir = targetDir(config, splitName);
        const cacheFile = path.join(dir, 'plan-labels.json');
        const hash = createHash('sha1').update(fs.readFileSync(file)).update(JSON.stringify(rig.materials)).update('fractions-v1').digest('hex').slice(0, 12);
        let labels: Label[] | null = null;
        if (!opts.relabel && fs.existsSync(cacheFile)) {
          const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as { hash: string; labels: Label[] };
          if (cached.hash === hash) labels = cached.labels;
        }
        if (!labels) {
          if (!provider.describe) {
            row.action = `needs labels: provider "${provider.name}" cannot describe images; write ${path.relative(config.root, cacheFile)} by hand`;
            continue;
          }
          const grid = path.join(dir, 'plan-grid.png');
          await gridImage(file, grid);
          const subject = (existing?.subject as string | undefined) ?? (target.compose === 'sheet' ? (target.assets[target.names?.indexOf(asset) ?? assetNames(target).indexOf(asset)] ?? asset) : target.compose === 'tileset' || target.compose === 'iso-wall' ? '' : target.subject);
          const prompt = templatesFor(config).render('plan-label', {
            subject,
            maxParts: rule.maxParts,
            materials: Object.entries(rig.materials).map(([name, m]) => ({ name, describe: m.describe })),
          });
          emit({ type: 'start', step: 'plan', target: ref, message: 'labelling pieces' });
          try {
            const answer = await withRetry('plan', ref, () => provider.describe!(prompt, grid, { log: (line) => emit({ type: 'log', message: line }) }), 'text');
            labels = parseLabels(answer);
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(cacheFile, `${JSON.stringify({ hash, labels, answer }, null, 2)}\n`);
          } catch (error) {
            row.action = `labelling failed: ${failure(error)}`;
            emit({ type: 'error', step: 'plan', target: ref, message: row.action });
            if (error instanceof RateLimitError) break;
            continue;
          }
          await pause();
        }
        // Locked pieces stay first in the list, so they take their pixels first: the plan cuts round them.
        const locked = opts.ignoreLocks ? [] : ((existing?.pieces as Record<string, any>[] | undefined) ?? []).filter((p) => p.locked);
        const { pieces, dropped } = planPieces(base, toPixels(labels, base.width, base.height), rig, rule.maxParts, locked as KeptPiece[]);
        row.dropped = dropped;
        if (opts.ignoreLocks) row.plan = { pieces, existing: (existing?.pieces as Record<string, unknown>[] | undefined) ?? [] };
        const merged = [...locked, ...pieces.filter((p) => !locked.some((l) => l.id === p.id))];
        row.pieces = merged.map((p) => `${p.id} (${p.material ?? '?'}, ${p.mode ?? 'detach'})`);
        if (merged.length === 0) {
          row.action = 'nothing moves';
          if (!opts.dry) still = true;
          continue;
        }
        if (!opts.dry) still = false;
        row.action = existing ? `replanned ${splitName}` : `planned ${splitName}`;
        if (opts.dry) continue;
        const fills = merged.filter((p) => p.mode === 'fill');
        const baseTarget = raw.find((t) => t.target === target.target) as Record<string, any>;
        const entry: Record<string, unknown> = {
          target: splitName,
          compose: 'split',
          kind: target.kind,
          // A split shares its base's pixels and scale: `rig.group` only when it packs at the base's scale.
          group: existing?.group ?? (rig.group && (config.atlas.groupScale[rig.group] ?? config.atlas.scale) === scaleFor(target) ? rig.group : baseTarget?.group),
          ...((existing?.aspect ?? rig.aspect) ? { aspect: existing?.aspect ?? rig.aspect } : {}),
          base: ref,
          subject: existing?.subject ?? (target.compose === 'sheet' ? asset.replace(/-/g, ' ') : target.compose === 'tileset' || target.compose === 'iso-wall' ? '' : target.subject),
          ...((existing?.notes ?? rig.notes) ? { notes: existing?.notes ?? rig.notes } : {}),
          ...((existing?.background ?? baseTarget?.background) && (fills.length || existing?.add) ? { background: existing?.background ?? baseTarget?.background } : {}),
          ...(fills.length ? { plate: existing?.plate ?? `the ${fills.map((p) => p.id.replace(/-/g, ' ')).join(', ')}. Paint what is behind them` } : existing?.plate ? { plate: existing.plate } : {}),
          ...(existing?.add ? { add: existing.add } : {}),
          pieces: merged,
          // The pieces are measured on the base's current final.
          pieceScale: readMeta(config, target).finalScale ?? scaleFor(target),
          plan: { source: 'auto', score: complexity.score },
        };
        updates.push({ entry, after: target.target });
        // A new plan needs a new review. Its masks and lights are new, measured on the current base final.
        const known = byName.get(splitName);
        if (known) {
          const splitMeta = readMeta(config, known);
          splitMeta.plan = { status: 'pending' };
          if (splitMeta.stale && fileSha(file) === splitMeta.stale.sha256) clearStale(splitMeta, ['masks', 'lights']);
          writeMeta(config, splitMeta);
        }
      } finally {
        // Labelling takes minutes: read the file again, so a review made meanwhile is kept.
        if (still !== undefined) {
          const meta = readMeta(config, target);
          if (still) meta.assets[asset] = { ...meta.assets[asset]!, still: true };
          else delete meta.assets[asset]!.still;
          writeMeta(config, meta);
        }
      }
    }
    if (updates.length > 0 && !opts.dry) {
      // Re-read the manifest and change only the plans, so an edit made meanwhile is kept.
      const fresh = JSON.parse(fs.readFileSync(config.manifestPath, 'utf8')) as Record<string, unknown>[];
      for (const { entry, after } of updates) {
        const at = fresh.findIndex((t) => t.target === entry.target);
        // Never replace another base's split, or a target that is not a split.
        if (at >= 0 && (fresh[at]!.compose !== 'split' || fresh[at]!.base !== entry.base)) {
          emit({ type: 'error', step: 'plan', target: String(entry.base), message: `not written: ${String(entry.target)} is in the manifest already for ${String(fresh[at]!.base ?? fresh[at]!.compose)}` });
          continue;
        }
        if (at >= 0) fresh.splice(at, 1);
        // A split comes after its base target: every command reads the manifest in that order.
        const base = fresh.findIndex((t) => t.target === after);
        fresh.splice(at >= 0 && at > base ? at : base + 1, 0, entry);
      }
      fs.writeFileSync(config.manifestPath, `${JSON.stringify(fresh, null, 2)}\n`);
    }
    return rows;
  };

  return { plan };
}
