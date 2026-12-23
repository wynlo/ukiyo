import type { ResolvedConfig } from '../config.js';
import { isDerived, isRoom, type LayerTarget, type PuppetTarget, type SplitTarget, type Target, type TextureTarget, type TilesetTarget } from '../manifest.js';
import { declaredAspect } from '../ops/aspect.js';
import type { Facing } from '../ops/iso.js';
import { viewOf } from '../view.js';
import { loadTemplates, type TemplateSet } from './templates.js';

/**
 * Prompt composer. The wording lives in the template files under
 * `prompts/<version>/`. This module builds the view each template reads:
 * project context, the style file, and the target's fields.
 */

export function templatesFor(config: ResolvedConfig): TemplateSet {
  return loadTemplates(config.prompts.version, config.promptsDir);
}

function styleView(config: ResolvedConfig) {
  const style = config.styleGuide;
  return {
    lock: style.styleLock.trim() || style.description.trim(),
    palette: style.palette.map((entry) => `${entry.name} ${entry.hex} (${entry.usage})`).join(', '),
    shapeLanguage: style.shapeLanguage.join(', '),
    renderingRules: style.renderingRules,
    negative: [...new Set(style.bannedTraits.map((trait) => trait.trim()).filter(Boolean))].join(', '),
    lineless: style.linework.outlineColor.toLowerCase() === 'none',
    outlineColor: style.linework.outlineColor,
    outlineThickness: style.linework.outlineThickness,
    shading: style.shading?.trim() ?? '',
    detail: style.detail,
  };
}

/** The prompt text for each direction. */
const FACING_TEXT: Record<Facing, string> = {
  se: 'facing the lower right of the picture, so its front shows on the right side',
  sw: 'facing the lower left of the picture, so its front shows on the left side',
  ne: 'facing the upper right of the picture, away from the viewer, so its back shows on the left side and its face does not show',
  nw: 'facing the upper left of the picture, away from the viewer, so its back shows on the right side and its face does not show',
};

/** The fields of the `_iso` partial, or undefined for front-facing art. */
function isoView(config: ResolvedConfig, target: Target) {
  if (viewOf(config, target) !== 'isometric') return undefined;
  const [w, d] = target.footprint ?? [];
  const cells = (n: number) => `${n} cell${n === 1 ? '' : 's'}`;
  return {
    footprint: w && d ? { w: cells(w), d: cells(d), square: w === d } : undefined,
    facing: target.facing ? FACING_TEXT[target.facing] : '',
    facings: target.compose === 'strip' && Boolean(target.facings),
  };
}

function baseView(config: ResolvedConfig, target: Target) {
  return {
    iso: isoView(config, target),
    project: { name: config.project.name, description: config.project.description.trim() },
    style: styleView(config),
    additional: [config.style.additionalDetails.trim(), target.notes?.trim() ?? ''].filter(Boolean).join('\n'),
    subject: 'subject' in target ? target.subject.trim() : '',
    size: defaultSize(target),
    background: target.background ?? config.styleGuide.canvas.backgroundColor,
    tint: Boolean(target.tint),
    // Backdrops state their aspect in their own template; a layer copies its base.
    aspect: target.compose === 'backdrop' || target.compose === 'iso-wall' || isDerived(target) ? '' : (declaredAspect(config, target)?.label ?? ''),
  };
}

export function defaultSize(target: Target): string {
  if (target.size) {
    return target.size;
  }
  switch (target.compose) {
    case 'sheet':
    case 'parts':
    case 'layer':
    case 'split':
    case 'puppet':
    case 'texture':
    case 'tileset':
    case 'iso-wall':
      return '1024x1024';
    case 'single':
      return '1024x1024';
    case 'strip':
      return target.frames.length > 3 ? '1536x1024' : '1024x1024';
    case 'effect':
      return '1536x1024';
    case 'backdrop':
      // A room is about as tall as it is wide. Its `aspect` has no effect.
      if (isRoom(target)) return '1024x1024';
      switch (target.aspect) {
        case '3:1':
          return '1536x512';
        case '2:1':
          return '1536x768';
        case '16:9':
          return '1536x864';
        case '9:16':
          return '864x1536';
        default:
          return '1024x1024';
      }
  }
}

function posesFor(config: ResolvedConfig, templates: TemplateSet, target: Extract<Target, { compose: 'strip' }>): string[] {
  if (target.poses && target.poses.length === target.frames.length) {
    return target.poses;
  }
  if (viewOf(config, target) !== 'isometric') return target.frames.map((frame) => templates.poses[frame] ?? frame.replace(/-/g, ' '));
  // The prompt names the direction separately, so `idle-se` uses the pose `idle`.
  return target.frames.map((frame) => {
    const pose = frame.replace(/^(se|sw|ne|nw)-|-(se|sw|ne|nw)$/, '');
    return templates.isoPoses[pose] ?? templates.poses[pose] ?? pose.replace(/-/g, ' ');
  });
}

/** The direction of a strip frame, when the strip has one for each frame. */
function frameFacing(target: Extract<Target, { compose: 'strip' }>, index: number): string {
  const facing = target.facings?.[index];
  return facing ? FACING_TEXT[facing] : '';
}

export function composePrompt(config: ResolvedConfig, target: Target): string {
  const templates = templatesFor(config);
  const view = baseView(config, target);

  switch (target.compose) {
    case 'sheet':
      return templates.render('sheet', {
        ...view,
        category: target.category?.trim() || 'Game assets',
        assets: target.assets
          .map((name) => name.trim())
          .filter(Boolean)
          .map((name, index) => ({ n: index + 1, name })),
        trueScale: Boolean(target.trueScale),
      });

    case 'single':
      return templates.render('single', view);

    case 'strip': {
      const poses = posesFor(config, templates, target);
      return templates.render('strip', { ...view, character: Boolean(target.character), frames: target.frames.map((name, index) => ({ n: index + 1, name, pose: poses[index], facing: frameFacing(target, index) })) });
    }

    case 'effect':
      return templates.render('effect', { ...view, count: target.frames, loop: target.loop, add: target.blend === 'add', bottom: target.anchor === 'bottom' });

    case 'backdrop':
      if (isRoom(target)) return templates.render('room', view);
      return templates.render('backdrop', { ...view, aspect: target.aspect, seamless: Boolean(target.seamless) });

    case 'texture': {
      const width = target.width ?? config.kinds[target.kind]?.width ?? 1;
      const material = templates.render('texture', { ...view, wall: target.surface === 'wall', shown: Math.round(width * config.atlas.unit), across: Math.max(1, Math.round(width * 8)) });
      return target.repair ? `${material}\n\n## repair\n${composeRepairPrompt(config, target)}` : material;
    }

    case 'tileset':
      return target.edge ? composeEdgePrompt(config, target) : '(no generation: the tiles are made from the textures)';

    case 'iso-wall':
      return '(no generation: both walls are made from the base)';

    case 'layer':
      return target.layers.map((layer) => `## ${layer.id}\n${composeLayerPrompt(config, target, layer)}`).join('\n\n');

    case 'split':
      return [
        ...(target.plate ? [`## plate\n${composeSplitPrompt(config, target, 'plate', target.plate)}`] : []),
        ...target.add.map((entry) => `## ${entry.id}\n${composeSplitPrompt(config, target, 'add', entry.label)}`),
      ].join('\n\n') || '(no generation: the pieces are cut from the base)';

    case 'puppet':
      return [`## body\n${composePuppetPrompt(config, target)}`, ...target.limbs.filter((limb) => limb.draw).map((limb) => `## ${limb.id}\n${composePuppetPrompt(config, target, limb)}`), ...target.faces.map((face) => `## ${face.id}\n${composeFacePrompt(config, target, face.label)}`)].join('\n\n');

    case 'parts':
      return templates.render('parts', {
        ...view,
        reference: Boolean(target.reference),
        rigged: Boolean(target.rig),
        rigType: target.rigType,
        parts: target.parts.map((part) => ({ label: part.label, required: part.required, pivotHint: part.pivotHint?.toLowerCase() })),
      });
  }
}

/** The first call of a texture: the material, without the repair section that `ukiyo prompt` also prints. */
export function composeTexturePrompt(config: ResolvedConfig, target: TextureTarget): string {
  return composePrompt(config, { ...target, repair: false });
}

/** The edit of a texture's joins. The image shows them as a cross at the centre. */
export function composeRepairPrompt(config: ResolvedConfig, target: TextureTarget): string {
  return templatesFor(config).render('texture-repair', baseView(config, target));
}

/** The edit of a tileset's map: what is drawn where the two materials meet. */
export function composeEdgePrompt(config: ResolvedConfig, target: TilesetTarget): string {
  return templatesFor(config).render('tileset-edge', {
    ...baseView(config, target),
    background: target.background ?? (config.cutout.mode === 'chroma' ? config.cutout.chroma : config.styleGuide.canvas.backgroundColor),
    edge: target.edge?.trim(),
    side: target.view === 'side',
    front: target.view === 'front',
    flat: target.view === 'top-down',
  });
}

/**
 * One overlay for a `layer` target. The source image is the base drawn in a
 * flat marker colour; the model redraws it with one thing added. ukiyo then
 * registers the result to the base and keeps only the new pixels.
 */
export function composeLayerPrompt(config: ResolvedConfig, target: LayerTarget, layer: { id: string; label: string }): string {
  return templatesFor(config).render('layer', {
    ...baseView(config, target),
    background: target.background ?? (config.cutout.mode === 'chroma' ? config.cutout.chroma : config.styleGuide.canvas.backgroundColor),
    label: layer.label.trim(),
    baseTint: target.baseTint,
  });
}

/**
 * One edit for a `split` target. `plate` removes things from the base (the
 * base is shown in its own colours); `add` draws a new thing onto it (the
 * base is shown in a flat marker colour, like a `layer`).
 */
export function composeSplitPrompt(config: ResolvedConfig, target: SplitTarget, kind: 'plate' | 'add', label: string): string {
  return templatesFor(config).render(kind === 'plate' ? 'split-plate' : 'split-add', {
    ...baseView(config, target),
    background: target.background ?? (config.cutout.mode === 'chroma' ? config.cutout.chroma : config.styleGuide.canvas.backgroundColor),
    label: label.trim(),
    baseTint: target.baseTint,
  });
}

/**
 * One edit for a `puppet` target. Without `limb`: the approved character
 * without its limbs. With `limb`: the body in the marker colour with that
 * limb drawn on it.
 */
export function composePuppetPrompt(config: ResolvedConfig, target: PuppetTarget, limb?: { label: string; floating?: boolean }, marker = target.marker ?? '(chosen by `ukiyo gen`)'): string {
  return templatesFor(config).render(limb ? 'puppet-limb' : 'puppet-body', {
    ...baseView(config, target),
    background: target.background ?? (config.cutout.mode === 'chroma' ? config.cutout.chroma : config.styleGuide.canvas.backgroundColor),
    limbs: target.limbs.map((entry) => ({ label: entry.label.trim() })),
    ...(limb ? { label: limb.label.trim(), floating: Boolean(limb.floating), marker } : {}),
  });
}

/** One edit for a face of a `puppet` target: the approved character with another face. */
export function composeFacePrompt(config: ResolvedConfig, target: PuppetTarget, label: string): string {
  return templatesFor(config).render('puppet-face', {
    ...baseView(config, target),
    background: target.background ?? (config.cutout.mode === 'chroma' ? config.cutout.chroma : config.styleGuide.canvas.backgroundColor),
    label: label.trim(),
  });
}

/** Prompt for one more image of an effect: the frames that follow the ones in the source image. */
export function composeTakePrompt(config: ResolvedConfig, target: Extract<Target, { compose: 'effect' }>): string {
  return templatesFor(config).render('effect-take', { count: target.frames, subject: target.subject.trim() });
}

/** Prompt for `ukiyo edit`: the original prompt plus one instruction. */
export function composeEditPrompt(config: ResolvedConfig, originalPrompt: string, instruction: string, background = config.styleGuide.canvas.backgroundColor): string {
  return templatesFor(config).render('edit', { background, originalPrompt, instruction: instruction.trim() });
}

/** A per-frame edit instruction for `ukiyo animate`. */
export function framePoseInstruction(config: ResolvedConfig, target: Extract<Target, { compose: 'strip' }>, frame: string): string {
  const templates = templatesFor(config);
  const index = target.frames.indexOf(frame);
  const pose = posesFor(config, templates, target)[index] ?? frame;
  const facing = frameFacing(target, index);
  return templates.render('frame', { pose: facing ? `${pose}, ${facing}` : pose });
}
