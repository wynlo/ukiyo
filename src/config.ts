import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { referenceEntrySchema } from './manifest.js';
import { loadStyle, type StyleGuide } from './style.js';

export const CONFIG_FILE = 'ukiyo.json';

/** The camera of a project's art. `isometric` is the 2:1 dimetric projection (`ops/iso.ts`). */
export const viewSchema = z.enum(['front', 'isometric']);
export type View = z.infer<typeof viewSchema>;

const anchorSchema = z.enum(['top-left', 'top-center', 'center', 'bottom-center', 'bottom-left']);
export type Anchor = z.infer<typeof anchorSchema>;

const kindSchema = z.object({
  /** Target height in board units. Omit for backdrops (they use `width`). */
  height: z.number().positive().optional(),
  /** Target width in board units. Backdrops, textures and tiles only. */
  width: z.number().positive().optional(),
  anchor: anchorSchema.default('bottom-center'),
  /**
   * Width:height ratio of every final PNG of this kind, e.g. "3:2". `final`
   * pads each asset with transparent pixels to this ratio, anchored on
   * `anchor`. Omit to leave the trimmed size as it is.
   */
  aspect: z.string().regex(/^\d+(\.\d+)?:\d+(\.\d+)?$/, 'expected "width:height", e.g. "3:2"').optional(),
  /** Overrides the project's `view` for targets of this kind. */
  view: viewSchema.optional(),
});

/** `[low, high]`: a value is picked in this band per piece, from its id, so pieces never move in step. */
const bandSchema = z.tuple([z.number(), z.number()]);

/**
 * One motion of a material. `kind` is the project's own motion name
 * (`swing`, `flutter`, `flicker` …); ukiyo only copies it into the atlas, and
 * the game maps it to its own loops.
 */
const rigMotionSchema = z.object({
  kind: z.string().min(1),
  amount: bandSchema,
  periodMs: bandSchema.optional(),
  durationMs: bandSchema.optional(),
});

/** How one material of a prop moves, and where it turns. */
/**
 * How a light changes with time. `steady`: it does not. `flicker`: its
 * strength and radius change at random, as a flame does. `pulse`: they rise
 * and fall evenly. `amount` is the largest change as a share of the strength,
 * and `periodMs` the time after which the change repeats.
 */
const flickerSchema = z.object({
  kind: z.enum(['steady', 'flicker', 'pulse']).default('flicker'),
  amount: z.number().min(0).max(1).default(0.15),
  periodMs: z.number().positive().default(900),
});
export type Flicker = z.infer<typeof flickerSchema>;

const rigMaterialSchema = z.object({
  /** What the model looks for, e.g. "things that hang from a hook or a cord: lanterns, bells, buckets". */
  describe: z.string().min(1),
  /** At rest, in a loop. */
  rest: rigMotionSchema.optional(),
  /** Once, when the prop is used or tapped. */
  use: rigMotionSchema.optional(),
  /** Once, when a gust reaches it. */
  gust: rigMotionSchema.optional(),
  /**
   * Where the piece turns:
   * `contact-top` / `contact-bottom` / `contact`: the top, bottom or middle of
   * where it touches the rest (a hook, the top of a trunk, a hinge);
   * `top` / `bottom` / `center`: that point of its own box (a flame's base, a hub).
   */
  pivot: z.enum(['contact-top', 'contact-bottom', 'contact', 'top', 'bottom', 'center']),
  /** What the base keeps under the piece. Default: `detach` when the piece mostly touches air, else `fill`. */
  mode: z.enum(['detach', 'cover', 'fill']).optional(),
  /** Each level of a chain (a rope under a bell) starts this many ms after its parent. Default 0. */
  lag: z.number().min(0).default(0),
  /** Only in these phases, for the game (a lamp glows at night). */
  phases: z.array(z.string()).optional(),
  /**
   * The piece gives off light (see `ops/lights.ts`). `lit`: one light per
   * region drawn lit (a window, a flame, a glowing panel). `body`: one light
   * at the bright body of the piece (a paper lantern drawn unlit by day).
   */
  emits: z.enum(['lit', 'body']).optional(),
  /** How the light of the piece changes with time. Written to each of its light points in the atlas. */
  flicker: flickerSchema.optional(),
  /** A `particles` target that the piece gives off (embers of a flame, steam of a spout). Written to each of its light points. */
  emitter: z.string().min(1).optional(),
});

/** How `ukiyo final` finds lit regions. Every value has a default (`DEFAULT_LIGHT_RULES`). */
const lightRulesSchema = z.object({
  /**
   * Assets whose `<target>/<asset>` or subject matches this (case-insensitive
   * regular expression) are light sources. One with no emitting split piece is
   * searched as a whole for `lit` regions.
   */
  match: z.string().optional(),
  lit: z
    .object({
      minValue: z.number().min(0).max(1).optional(),
      /** One hue band in degrees, or a list of them. A band whose start is over its end goes through 0 (`[330, 20]`: reds). */
      hue: z.union([z.tuple([z.number(), z.number()]), z.array(z.tuple([z.number(), z.number()])).min(1)]).optional(),
      minSat: z.number().min(0).max(1).optional(),
      core: z.object({ maxSat: z.number().min(0).max(1), minValue: z.number().min(0).max(1) }).optional(),
    })
    .optional(),
  body: z.object({ minValue: z.number().min(0).max(1) }).optional(),
  open: z.number().int().min(0).max(4).optional(),
  minArea: z.number().int().min(1).optional(),
  minThick: z.number().int().min(1).optional(),
  minShare: z.number().min(0).max(1).optional(),
  /** `flicker` of the lights that no split piece carries. */
  flicker: flickerSchema.optional(),
  /** `emitter` of the lights that no split piece carries. */
  emitter: z.string().min(1).optional(),
});

/** How `ukiyo final` finds water on a picture (`ops/water.ts`). */
const waterRulesSchema = z.object({
  /** Assets whose `<target>/<asset>` or subject matches this (case-insensitive regular expression) are searched for water. */
  match: z.string().min(1),
  /** Hue band of water, degrees. */
  hue: z.tuple([z.number(), z.number()]).default([165, 250]),
  minSat: z.number().min(0).max(1).default(0.18),
  minValue: z.number().min(0).max(1).default(0.25),
  /** Smallest region, as a share of the picture. */
  minShare: z.number().min(0).max(1).default(0.01),
});
export type WaterRules = z.infer<typeof waterRulesSchema>;

/** One input of the complexity score: `[low, high, weight]`. Below `low` scores 0, above `high` scores 1. */
const scoreTermSchema = z.tuple([z.number(), z.number(), z.number().min(0)]);

/**
 * Rules for multipart props (`ukiyo plan`). Every value is the project's:
 * ukiyo has no built-in materials, thresholds or weights.
 */
const rigSchema = z.object({
  materials: z.record(z.string(), rigMaterialSchema),
  /** Per kind: the complexity score from which a sprite gets a plan, and the most pieces a plan may have. */
  kinds: z.record(z.string(), z.object({ threshold: z.number().min(0).max(1), maxParts: z.number().int().min(1) })),
  /** Weights of the complexity score (see `ops/complexity.ts`). */
  score: z.object({
    /** Colour regions, a count. */
    regions: scoreTermSchema,
    /** Share of the silhouette's row and column spans that is not art: overhangs, gaps, hanging things. */
    protrusion: scoreTermSchema,
    /** Share of the art's pixels on a colour edge. */
    edges: scoreTermSchema,
    /** Separate pieces of art, a count. */
    components: scoreTermSchema,
  }),
  /** Siblings of one material react this many ms apart (a row of chimes). Default 0. */
  stagger: z.number().min(0).default(0),
  /**
   * Plan a sprite whatever its score when its name or subject matches one of
   * these (case-insensitive regular expressions): kinds of things that always
   * have a moving material, such as a lantern, a tree or a banner. The score
   * then only sets the order.
   */
  triggers: z.array(z.object({ match: z.string().min(1), material: z.string().optional() })).default([]),
  /** Never plan assets whose `<target>/<asset>` matches one of these (icons, flat ground). */
  exclude: z.array(z.string().min(1)).default([]),
  /** Only plan assets of these atlas groups. Default: every group. */
  groups: z.array(z.string()).optional(),
  /** Atlas group of the split targets `ukiyo plan` writes. Default: the base's group. */
  group: z.string().optional(),
  /** Declared aspect of the split targets `ukiyo plan` writes, e.g. "1:1". Default: the base kind's. */
  aspect: z.string().regex(/^\d+(\.\d+)?:\d+(\.\d+)?$/).optional(),
  /** `notes` of the split targets `ukiyo plan` writes: the art brief for their plate and add edits. */
  notes: z.string().optional(),
  /** Prefix of the split targets `ukiyo plan` writes: `<prefix><asset>`. Default "prop-". */
  prefix: z.string().default('prop-'),
  /** Light emitters: which assets are light sources and how lit regions are found (`ops/lights.ts`). */
  lights: lightRulesSchema.optional(),
  /**
   * The wind and light pass of `ukiyo plan` (see `effects` in meta.json).
   * `materials`: the materials the wind moves (paper, stems, canopies). A
   * sprite whose split has a piece of one of them, or whose name matches a
   * trigger of one of them, is proposed as moving in the wind.
   */
  wind: z.object({ materials: z.array(z.string()).default([]) }).optional(),
  /** Water on backdrops and sprites: `final` finds its regions and `pack` writes them to the frame, for shimmer and reflection. */
  water: waterRulesSchema.optional(),
});

export type RigConfig = z.infer<typeof rigSchema>;
export type RigMaterial = z.infer<typeof rigMaterialSchema>;
export type RigMotion = z.infer<typeof rigMotionSchema>;
export type RigLightRules = z.infer<typeof lightRulesSchema>;

const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'expected a colour such as "#5a6aa8"');

/**
 * Light and weather of the whole game. `pack` writes it to `scene.json` in
 * the atlas folder. A game applies it at run time: ukiyo bakes none of it
 * into the art.
 */
const sceneSchema = z.object({
  /**
   * Times of day, by name. `tint` multiplies the colours of the scene.
   * `ambient` is the light that reaches everything, 0 to 1. `lights` is how
   * strong the light points of the art are, 0 to 1: 0 by day, 1 at night.
   */
  phases: z.record(z.string(), z.object({ tint: hexColor.default('#ffffff'), ambient: z.number().min(0).max(1).default(1), lights: z.number().min(0).max(1).default(0) })).default({}),
  /**
   * Weather, by name. `emitters`: targets whose art is particles
   * (`particles`). `tint` and `ambient` multiply those of the time of day.
   * `wind`: how strong the wind on the multipart props is, 1 is the usual.
   * `flash`: lightning, as the mean time between two flashes.
   */
  weather: z.record(z.string(), z.object({ emitters: z.array(z.string().min(1)).default([]), tint: hexColor.optional(), ambient: z.number().min(0).max(1).optional(), wind: z.number().min(0).optional(), flash: z.object({ everyMs: z.number().positive(), color: hexColor.default('#ffffff') }).optional() })).default({}),
});
export type SceneConfig = z.infer<typeof sceneSchema>;

export const configSchema = z.object({
  project: z.object({
    name: z.string().min(1),
    description: z.string().default(''),
    /**
     * For an app that shares a manifest with other apps: more first words of
     * atlas groups that belong to this app. The desktop app puts their targets
     * in the section of this app. The folder name of the app needs no entry.
     */
    groups: z.array(z.string()).default([]),
  }),
  style: z
    .object({
      /** The project's style guide: YAML front matter plus a Markdown STYLE body. */
      file: z.string().default('art/style.md'),
      /** Appended as ADDITIONAL DETAILS. */
      additionalDetails: z.string().default(''),
    })
    .prefault({}),
  prompts: z
    .object({
      /** Built-in template version, a folder under ukiyo's `prompts/`. */
      version: z.string().default('v1'),
      /** Project folder with template files that override the built-in ones by name. */
      dir: z.string().optional(),
    })
    .prefault({}),
  /** The camera of the art. A kind or a target can override it. */
  view: viewSchema.default('front'),
  /** The grid of isometric art. */
  iso: z
    .object({
      /** Width of one grid cell in board units. Default: the width of kind `tile`, else 1. Use the width of the isometric tileset. */
      tile: z.number().positive().optional(),
    })
    .prefault({}),
  manifest: z.string().default('art/manifest.json'),
  out: z.string().default('art/generated'),
  provider: z
    .object({
      name: z.enum(['codex', 'openai', 'manual']).default('codex'),
      concurrency: z.number().int().min(1).max(4).default(1),
      gapMs: z.number().int().min(0).default(8000),
      model: z.string().default('gpt-image-2'),
      /** Codex agent model that relays the prompt (`-m`). Omit for the CLI default. */
      agentModel: z.string().optional(),
      /** Codex reasoning effort for the wrapper agent. */
      effort: z.enum(['low', 'medium', 'high']).default('low'),
      timeoutMs: z.number().int().min(10000).default(420000),
      /**
       * What one image from this provider can hold (`ukiyo size`). The image
       * model returns about 1.57 MP whatever size is asked (1254x1254,
       * 1536x1024, 1672x941, 2172x724), and no side ratio past 3:1. `fill` and
       * `cellFill` are measured from real output: the art in one cell of the
       * layout has a longest side of about `fill` times the square root of the
       * cell area, and at most `cellFill` times the cell side it lies along.
       */
      limits: z
        .object({
          maxPixels: z.number().int().min(65536).default(1572864),
          maxAspect: z.number().min(1).default(3),
          fill: z.number().min(0.1).max(1).default(0.72),
          cellFill: z.number().min(0.1).max(1).default(0.92),
        })
        .prefault({}),
    })
    .prefault({}),
  cutout: z
    .object({
      mode: z.enum(['flood', 'chroma', 'ink']).default('flood'),
      chroma: z.string().default('#00FF00'),
      threshold: z.number().min(1).default(102),
      feather: z.number().min(0).max(8).default(1.5),
      despill: z.boolean().default(true),
      /** Repaint solid pixels that blend the background into the art. Off by default; targets override it with `cutout.unmix`. */
      unmix: z
        .object({
          radius: z.number().int().min(1).max(8).default(3),
          minMix: z.number().min(0).max(1).default(0.15),
          maxMix: z.number().min(0).max(1).default(0.85),
          maxResidual: z.number().min(0).default(16),
        })
        .optional(),
      /** Component detection. */
      detectThreshold: z.number().min(1).default(34),
      minArea: z.number().int().min(1).default(400),
      mergeGap: z.number().int().min(0).default(14),
    })
    .prefault({}),
  atlas: z
    .object({
      dir: z.string().default('public/assets/atlas'),
      /** The target field with the atlas group. `game` is the old name of `group`. */
      groupBy: z
        .string()
        .default('group')
        .transform((field) => (field === 'game' ? 'group' : field)),
      /** Device pixel ratio the atlas is authored at. */
      scale: z.number().positive().default(2),
      /**
       * Per-group override of `scale`, e.g. `{ "critters": 4 }` for small
       * art that the game draws large. The atlas JSON records the group's
       * scale in `meta.scale`, and `stroke` stays the same width on screen.
       */
      groupScale: z.record(z.string(), z.number().positive()).default({}),
      /**
       * Optional scale the atlas ships at, lower than `scale` (e.g. 2 when the
       * finals are made at 3). `pack` resamples the finals of each group that
       * packs at `scale` and writes `shipScale` to `meta.scale`. A group with
       * its own `groupScale` other than `scale` ships at its own scale. The
       * finals stay at `scale`, and the drawn floor and the stale check still
       * use `scale`. Default: none, the atlas ships at the group's scale.
       */
      shipScale: z.number().positive().optional(),
      /** One board unit in CSS px at scale 1. */
      unit: z.number().positive().default(64),
      format: z.enum(['phaser-hash', 'folder']).default('phaser-hash'),
      padding: z.number().int().min(0).default(2),
      maxSize: z.number().int().min(256).default(4096),
      /**
       * Palette-quantize the atlas PNG (256 colours + alpha). About a quarter
       * of the bytes, but it bands gradients and anti-aliased edges. Off by default.
       */
      quantize: z.boolean().default(false),
      /** Pack into a power-of-two sheet, so WebGL 1 can build mipmaps for it. */
      pot: z.boolean().default(false),
      quality: z.number().int().min(1).max(100).default(90),
    })
    .prefault({}),
  /**
   * Sample colours per tint channel ("fur", "fabric"). `ukiyo proof` uses
   * them to preview tinted assets and layer combinations.
   */
  tints: z.record(z.string(), z.array(z.string().regex(/^#[0-9a-fA-F]{6}$/)).min(1)).default({}),
  /** Multipart prop rules for `ukiyo plan`. Optional: without it `plan` does nothing. */
  rig: rigSchema.optional(),
  scene: sceneSchema.optional(),
  /**
   * Reference images sent with every generation call (see `src/references.ts`).
   * Optional. Without it, the first target's raw.png is the only reference.
   */
  references: z
    .object({
      /** Always sent: file paths relative to ukiyo.json, or `<target>/<asset>` ids. */
      anchors: z.array(referenceEntrySchema).default([]),
      /**
       * Send the anchors with every call, first, even when a target sets
       * `referencesMode: "replace"` or `"none"` or a call uses `--refs-only`.
       * They do not count against `max` or a target's `maxReferences`
       * (`maxImages` still caps the call). Only `--no-refs` drops them.
       */
      lockAnchors: z.boolean().default(false),
      /** Also send the first target's ref.png or raw.png, as ukiyo did before `references`. */
      firstTarget: z.boolean().default(false),
      /** Picks from finished assets of the project. */
      auto: z
        .object({
          /** The most automatic picks per call. 0 turns them off. */
          max: z.number().int().min(0).default(2),
          /** A candidate qualifies when it has the same `kind`, the same atlas group, or a shared tag. */
          match: z.array(z.enum(['kind', 'group', 'tag'])).min(1).default(['kind']),
          /** The most picks from one target, so the picks come from different sheets. */
          perTarget: z.number().int().min(1).default(1),
          /** Only assets generated on or after this ISO date, so art made before a style change is not picked. */
          since: z.string().optional(),
          /** Only assets of targets whose last gate passed (see `gates`). */
          requireGate: z.boolean().default(false),
        })
        .prefault({}),
      /** Automatic picks may use pending assets. Default: approved assets only. */
      includePending: z.boolean().default(false),
      /** The most reference images per call, not counting the input image of an edit. */
      max: z.number().int().min(0).default(4),
      /** The most images per call in total, including the input image. Set it to what the provider accepts. */
      maxImages: z.number().int().min(1).default(5),
      /** Tell the model the frame, content box and game size of each asset reference. */
      framing: z.boolean().default(true),
    })
    .optional(),
  /**
   * Commands run after `ukiyo final` for each target (see `src/gates.ts`).
   * `{target}` and `{config}` are replaced. Exit code 0 passes; `pack`
   * refuses a target whose last gate failed.
   */
  gates: z
    .array(
      z.object({
        name: z.string().min(1),
        command: z.string().min(1),
        timeoutMs: z.number().int().min(1000).default(120000),
        /** A failed run makes `pack` refuse the target. Set false for a gate that only marks assets in meta.json. */
        blocksPack: z.boolean().default(true),
      }),
    )
    .default([]),
  kinds: z.record(z.string(), kindSchema).default({
    backdrop: { width: 8, anchor: 'top-left' },
    furniture: { height: 2, anchor: 'bottom-center' },
    visitor: { height: 1.5, anchor: 'bottom-center' },
    item: { height: 0.75, anchor: 'center' },
    icon: { height: 0.5, anchor: 'center' },
    fx: { height: 0.75, anchor: 'center' },
    tile: { width: 1, anchor: 'top-left' },
  }),
});

export type UkiyoConfig = z.infer<typeof configSchema>;

export type ResolvedConfig = UkiyoConfig & {
  /** Directory that holds ukiyo.json. Every relative path resolves from here. */
  root: string;
  /** Absolute path of ukiyo.json. */
  configPath: string;
  styleGuide: StyleGuide;
  styleFile: string;
  /** Absolute `prompts.dir`, when set. */
  promptsDir?: string;
  manifestPath: string;
  outDir: string;
  atlasDir: string;
};

export function findConfigPath(start = process.cwd()): string | null {
  let dir = path.resolve(start);
  for (;;) {
    const candidate = path.join(dir, CONFIG_FILE);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return null;
    }
    dir = parent;
  }
}

/** Every ukiyo.json below `root` (not `root` itself), for `ukiyo proof`. Skips hidden directories, node_modules, dist and build. */
export function findNestedConfigs(root: string, maxDepth = 4): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || ['node_modules', 'dist', 'build'].includes(entry.name)) continue;
      const sub = path.join(dir, entry.name);
      const candidate = path.join(sub, CONFIG_FILE);
      if (fs.existsSync(candidate)) found.push(candidate);
      if (depth < maxDepth) walk(sub, depth + 1);
    }
  };
  walk(path.resolve(root), 1);
  return found.sort();
}

export function loadConfig(explicitPath?: string): ResolvedConfig {
  const configPath = explicitPath ? path.resolve(explicitPath) : findConfigPath();
  if (!configPath) {
    throw new Error(`No ${CONFIG_FILE} found here or above. Run \`ukiyo init\`.`);
  }
  const raw = JSON.parse(fs.readFileSync(configPath, 'utf8')) as unknown;
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid ${configPath}:\n${parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n')}`);
  }
  if (raw && typeof raw === 'object' && 'style' in raw && raw.style && typeof raw.style === 'object' && 'preset' in raw.style) {
    throw new Error(`${configPath}: style.preset was removed. Put the style in a project file and set style.file (default art/style.md).`);
  }
  const config = parsed.data;
  const root = path.dirname(configPath);
  const styleFile = path.resolve(root, config.style.file);
  return {
    ...config,
    root,
    configPath,
    styleGuide: loadStyle(styleFile),
    styleFile,
    promptsDir: config.prompts.dir ? path.resolve(root, config.prompts.dir) : undefined,
    manifestPath: path.resolve(root, config.manifest),
    outDir: path.resolve(root, config.out),
    atlasDir: path.resolve(root, config.atlas.dir),
  };
}

export function defaultConfig(name: string, view: View = 'front'): UkiyoConfig {
  const config = configSchema.parse({ project: { name, description: '' }, view });
  // Wall panels are drawn from the front, and an `iso-wall` target turns them into isometric walls.
  if (view === 'isometric') config.kinds.wall = { height: 2, anchor: 'bottom-left', view: 'front' };
  return config;
}

export function writeConfig(dir: string, config: UkiyoConfig): string {
  const target = path.join(dir, CONFIG_FILE);
  fs.writeFileSync(target, `${JSON.stringify(config, null, 2)}\n`);
  return target;
}
