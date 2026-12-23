import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { findConfigPath, loadConfig, type ResolvedConfig } from './config.js';
import { loadManifest, type Manifest } from './manifest.js';
import { createProvider } from './providers/index.js';
import { runState } from './queue/run.js';
import { readQueue } from './queue/store.js';
import { skillInstallState } from './skill.js';
import { checkViews, viewOf } from './view.js';

export type Check = { name: string; ok: boolean; details: string[] };

/** Warnings about a style file or project templates that ask for another view than the isometric targets. */
export function viewWarnings(config: ResolvedConfig, manifest: Manifest): string[] {
  const isometric = manifest.filter((t) => t.compose !== 'iso-wall' && viewOf(config, t) === 'isometric');
  if (isometric.length === 0) return [];
  const style = config.styleGuide;
  const file = path.relative(config.root, config.styleFile);
  const out: string[] = [];
  const asks = [style.description, style.styleLock, ...style.shapeLanguage, ...style.renderingRules, config.style.additionalDetails].join('\n').match(/front[- ]facing|straight[- ]on|side view|eye[- ]level/i);
  if (asks) out.push(`warning: ${file} says "${asks[0]}", but ${isometric.length} target${isometric.length === 1 ? ' is' : 's are'} isometric. Remove it, or say which targets it is for.`);
  const bans = style.bannedTraits.find((trait) => /isometric|dimetric|three[- ]quarter|angled/i.test(trait));
  if (bans) out.push(`warning: ${file} bans "${bans}", but ${isometric.length} target${isometric.length === 1 ? ' is' : 's are'} isometric. Remove it from bannedTraits.`);
  const { promptsDir } = config;
  const old = promptsDir ? ['single', 'sheet', 'strip', 'parts'].map((name) => path.join(promptsDir, `${name}.md`)).filter((file) => fs.existsSync(file) && !/\{\{(#if|>) *iso/.test(fs.readFileSync(file, 'utf8'))) : [];
  if (old.length) out.push(`warning: ${old.map((template) => path.basename(template)).join(', ')} in ${path.relative(config.root, promptsDir!)} has no isometric text. Copy the {{#if iso}} block from the built-in template.`);
  return out;
}

export async function runDoctor(configPath?: string): Promise<Check[]> {
  const checks: Check[] = [];

  // sharp
  try {
    const buffer = await sharp({ create: { width: 2, height: 2, channels: 4, background: '#fff' } }).png().toBuffer();
    checks.push({ name: 'sharp', ok: buffer.length > 0, details: [`sharp ${sharp.versions.sharp}, libvips ${sharp.versions.vips}`] });
  } catch (error) {
    checks.push({ name: 'sharp', ok: false, details: [error instanceof Error ? error.message : String(error)] });
  }

  // config
  let config: ResolvedConfig | null = null;
  const found = configPath ?? findConfigPath();
  if (!found) {
    checks.push({ name: 'config', ok: false, details: ['no ukiyo.json here or above. Run `ukiyo init`'] });
  } else {
    try {
      config = loadConfig(found);
      checks.push({ name: 'config', ok: true, details: [found, `style ${path.relative(config.root, config.styleFile)} (${config.styleGuide.name})`, `prompts ${config.prompts.version}${config.promptsDir ? ` + ${path.relative(config.root, config.promptsDir)}` : ''}`, `provider ${config.provider.name}`] });
    } catch (error) {
      checks.push({ name: 'config', ok: false, details: [error instanceof Error ? error.message : String(error)] });
    }
  }

  // manifest
  if (config) {
    try {
      const manifest = loadManifest(config.manifestPath);
      checkViews(config, manifest);
      const unknownKinds = manifest.filter((t) => !config!.kinds[t.kind]).map((t) => `${t.target} uses kind "${t.kind}"`);
      checks.push({ name: 'manifest', ok: unknownKinds.length === 0, details: [`${manifest.length} targets in ${path.relative(config.root, config.manifestPath)}`, ...unknownKinds, ...viewWarnings(config, manifest)] });
    } catch (error) {
      checks.push({ name: 'manifest', ok: false, details: [error instanceof Error ? error.message : String(error)] });
    }
    // out dir writable
    try {
      fs.mkdirSync(config.outDir, { recursive: true });
      fs.accessSync(config.outDir, fs.constants.W_OK);
      checks.push({ name: 'output', ok: true, details: [config.outDir] });
    } catch (error) {
      checks.push({ name: 'output', ok: false, details: [error instanceof Error ? error.message : String(error)] });
    }
    // queue
    try {
      const entries = readQueue(config).entries;
      const count = (status: string) => entries.filter((e) => e.status === status).length;
      const run = runState(config);
      checks.push({ name: 'queue', ok: true, details: [`${count('queued')} queued, ${count('running')} running, ${count('failed') + count('refused') + count('stale')} failed, refused or stale`, run ? `the queue run ${run.pid} is ${run.state}` : 'no queue run is active'] });
    } catch (error) {
      checks.push({ name: 'queue', ok: false, details: [error instanceof Error ? error.message : String(error)] });
    }
    // provider
    try {
      const result = await createProvider(config).check();
      checks.push({ name: `provider:${config.provider.name}`, ok: result.ok, details: result.details });
    } catch (error) {
      checks.push({ name: `provider:${config.provider.name}`, ok: false, details: [error instanceof Error ? error.message : String(error)] });
    }
  }

  // skill
  const skill = skillInstallState();
  checks.push({ name: 'skill', ok: skill.installed, details: [skill.installed ? `installed at ${skill.path}` : 'not installed. Run `ukiyo skill install`'] });

  return checks;
}
