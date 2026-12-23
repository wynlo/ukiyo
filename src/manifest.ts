import { limbLabel } from './ops/limbs.js';
import { headOf, MOTION_PRESETS } from './ops/motion.js';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { PARTICLE_PRESETS } from './ops/particles.js';
import { faceNames } from './ops/front.js';
import { FACINGS } from './ops/iso.js';
import { BLOCK, TILE_NAMES } from './ops/tileset.js';

const nameSchema = z
  .string()
  .min(1)
  .regex(/^[a-z0-9][a-z0-9-]*$/, 'lowercase letters, digits and dashes only');

/**
 * A reference image: a `<target>/<asset>` id of this project, or a file path
 * relative to `ukiyo.json`. The object form sets the role the prompt gives it.
 */
export const referenceEntrySchema = z.union([
  z.string().min(1),
  z.object({ ref: z.string().min(1), role: z.enum(['character', 'style', 'proportions', 'family']).optional() }),
]);
export type ReferenceEntry = z.infer<typeof referenceEntrySchema>;

const pair = z.tuple([z.number(), z.number()]);

const base = {
  target: nameSchema,
  /** Kind key in `ukiyo.json` `kinds`. */
  kind: z.string().min(1),
  /** Atlas group. Matches `atlas.groupBy` (default "group"). */
  group: z.string().min(1).optional(),
  /** Override the kind's height in board units. */
  height: z.number().positive().optional(),
  /** Override the kind's width in board units (backdrops). */
  width: z.number().positive().optional(),
  /**
   * The largest size in CSS px that any game draws this art at, measured on
   * its longest side. `final` exports at least `drawn` x 3 px on that side,
   * and `pack` refuses a frame under it. For `parts`, the size of the
   * reference part: `uniformFrom`, else the part with the longest side.
   * On a `layer`, the size of each layer frame: `final` of the base raises
   * the base export so the layer reaches it. Not allowed on `split`: it takes
   * the scale of its base.
   */
  drawn: z.number().positive().optional(),
  /** Extra prompt lines for this target only. */
  notes: z.string().optional(),
  /** Override the kind's `aspect` (width:height of the final PNG), e.g. "16:9". */
  aspect: z.string().regex(/^\d+(\.\d+)?:\d+(\.\d+)?$/, 'expected "width:height", e.g. "3:2"').optional(),
  /** Output image size hint, e.g. "1024x1024". */
  size: z.string().regex(/^\d+x\d+$/).optional(),
  /**
   * Light points by hand, per output (the asset name, or a split's piece id,
   * or `plate` for the lit regions a split leaves on its plate).
   * Points are in px of the output's final PNG; for a split, in px of the
   * base's final PNG, like joints. A locked entry replaces what `ukiyo final`
   * finds; `points: []` says the output gives no light.
   */
  /**
   * Atlas px per CSS px of the final the locked `lights` points were measured
   * on. `final` scales `x`, `y` and `radius` by the current export scale over
   * this one. Default 2: points written before this field.
   */
  lightScale: z.number().positive().optional(),
  lights: z
    .record(
      z.string(),
      z.object({
        locked: z.boolean().optional(),
        points: z.array(z.object({ x: z.number(), y: z.number(), radius: z.number().positive(), color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(), intensity: z.number().min(0).max(1).optional() })),
      }),
    )
    .optional(),
  /** Per-target cut-out overrides for subjects close to the background colour. */
  cutout: z
    .object({
      threshold: z.number().min(1).optional(),
      mergeGap: z.number().int().min(0).optional(),
      minArea: z.number().int().min(1).optional(),
      /** Repaint solid pixels that blend the background into the art (a pink seam beside red on magenta). Off by default. */
      unmix: z
        .object({
          radius: z.number().int().min(1).max(8).default(3),
          minMix: z.number().min(0).max(1).default(0.15),
          maxMix: z.number().min(0).max(1).default(0.85),
          maxResidual: z.number().min(0).default(16),
        })
        .optional(),
    })
    .optional(),
  /**
   * Generate on this solid background instead of the style's, and cut by
   * chroma-keying it. For subjects that share the style background colour
   * (a white rabbit on cream).
   */
  background: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  /**
   * Runtime tint channel. The prompt asks for white and light-grey fills, and
   * `final` turns fills neutral grey while keeping the outline, so a multiply
   * tint at runtime gives clean colours. Recorded in meta and the atlas.
   */
  tint: z.string().regex(/^[a-z][a-z0-9-]*$/).optional(),
  /**
   * Outline width in final atlas px. `final` redraws the dark outline on its
   * inner side so it has this width after the resize, whatever scale the
   * target was shrunk by. Use the same value on targets that are drawn next
   * to each other. Isolated dark marks (eyes) are not changed.
   */
  stroke: z.number().positive().optional(),
  /** Outline colour for `stroke`, e.g. the furniture's outline colour. Default: the target's own outline colour. */
  strokeColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
  /** The camera of the art. Overrides the kind's `view` and the project's `view`. */
  view: z.enum(['front', 'isometric']).optional(),
  /**
   * Isometric `single`, `sheet` and `backdrop` only. The ground area of the
   * art in grid cells: `[w, d]`, with `w` along the edge that runs down to the
   * right and `d` along the edge that runs down to the left. It sets the size
   * of the art (unless `height` or `width` is set) and its pivot. All assets
   * of a sheet have the same footprint. A `backdrop` is a room of this size.
   */
  footprint: z.tuple([z.number().positive().multipleOf(0.5), z.number().positive().multipleOf(0.5)]).optional(),
  /** Isometric art only. The pivot as fractions of the art's box, when the pivot that `final` finds is wrong. */
  origin: z.tuple([z.number(), z.number()]).optional(),
  /** With `footprint`: how tall the box of the guide image is, in board units. For a room, the height of its walls. Default: from `height`, else 1 cell (1.5 for a room). */
  rise: z.number().positive().optional(),
  /** Isometric `single` and `strip` only. The grid direction the subject faces: `se` is down to the right. */
  facing: z.enum(FACINGS).optional(),
  /** Reference images for this target's generation calls (see `references` in `ukiyo.json`). */
  references: z.array(referenceEntrySchema).optional(),
  /**
   * How `references` combines with the project's: `add` (default) keeps the
   * anchors and automatic picks; `replace` uses only this list; `none` sends
   * no reference images.
   */
  referencesMode: z.enum(['add', 'replace', 'none']).optional(),
  /** The most reference images per call for this target. Overrides `references.max`. */
  maxReferences: z.number().int().min(0).optional(),
  /** Free labels. Automatic references can match on a shared tag (`references.auto.match`). */
  tags: z.array(z.string().min(1)).optional(),
  /**
   * Maps that `pack` makes from the art, for light at run time
   * (`ops/maps.ts`). `normal`: the direction each pixel faces, in
   * `<group>_n.png`. `emissive`: the pixels that give light, in
   * `<group>_e.png`. Both sheets have the frames of the atlas. `shadow`: an
   * ellipse on the ground under the art, written to the frame.
   */
  maps: z.array(z.enum(['normal', 'emissive', 'shadow'])).optional(),
  /**
   * The art is particles: `pack` writes an emitter of this name to
   * `meta.emitters`, with the frames of the target as its particles
   * (`ops/particles.ts`). `preset` gives every value, and any value set here
   * replaces it. On a `sheet`, `single`, `strip` or `effect` target. The
   * frames of a `strip` or an `effect` are a clip that each particle plays.
   */
  particles: z
    .object({
      preset: z.enum(PARTICLE_PRESETS),
      zone: z.enum(['top', 'area', 'point']).optional(),
      rate: z.number().min(0).optional(),
      burst: z.number().int().min(0).optional(),
      lifespanMs: pair.optional(),
      speed: pair.optional(),
      angle: z.number().optional(),
      spread: z.number().min(0).max(180).optional(),
      gravity: pair.optional(),
      scale: pair.optional(),
      alpha: z.array(z.number().min(0).max(1)).min(1).optional(),
      rotate: pair.optional(),
      sway: z.object({ amount: z.number().min(0), periodMs: z.number().positive() }).optional(),
      blend: z.enum(['add', 'alpha']).optional(),
      size: z.number().positive().optional(),
    })
    .strict()
    .optional(),
};

const planBand = z.tuple([z.number(), z.number()]);
const planMotion = z.object({ kind: z.string().min(1), amount: planBand, periodMs: planBand.optional(), durationMs: planBand.optional() });

/** Keyframed clips of a rig, by name. */
const rigClip = z.object({
  durationMs: z.number().positive(),
  loop: z.boolean().default(true),
  keys: z.record(
    nameSchema,
    z.array(z.object({ t: z.number().min(0), a: z.number().optional(), dx: z.number().optional(), dy: z.number().optional(), sx: z.number().optional(), sy: z.number().optional() })).min(1),
  ),
  /** Puppets only. Per limb, the face it shows from `t` on. `null` is its own art. */
  faces: z.record(nameSchema, z.array(z.object({ t: z.number().min(0), id: nameSchema.nullable() })).min(1)).optional(),
});

const rigAnimations = z.record(z.string().min(1), rigClip);

/** A clip of a `puppet`: a preset name, or the keys of a clip. */
const puppetAnimations = z.record(z.string().min(1), z.union([z.enum(MOTION_PRESETS), rigClip]));

const assetRef = z.string().regex(/^[a-z0-9-]+\/[a-z0-9-]+$/, 'expected <target>/<asset>');

export const targetSchema = z.discriminatedUnion('compose', [
  z.object({
    ...base,
    compose: z.literal('sheet'),
    /** Named assets on one sheet, in reading order. 2 to 9. */
    assets: z.array(z.string().min(1)).min(1).max(9),
    /** Output asset names; defaults to slugified `assets`. */
    names: z.array(nameSchema).optional(),
    category: z.string().optional(),
    /**
     * Draw assets at their true relative sizes instead of a similar size, so
     * a style reference shows how big a character is next to furniture.
     */
    trueScale: z.boolean().optional(),
  }),
  z.object({
    ...base,
    compose: z.literal('single'),
    subject: z.string().min(1),
  }),
  z.object({
    ...base,
    compose: z.literal('strip'),
    subject: z.string().min(1),
    /** Frame names in order. First is the rest pose. */
    frames: z.array(nameSchema).min(2).max(8),
    /** Pose descriptions per frame, same order. Defaults derived from frame names. */
    poses: z.array(z.string()).optional(),
    /**
     * The approved character this strip draws again (`<target>/<asset>`). It
     * is sent with every call as the character reference, and `final` warns
     * when the body of a frame differs from it.
     */
    character: assetRef.optional(),
    /** Isometric strips: the direction of each frame, same order. Replaces `facing`. */
    facings: z.array(z.enum(FACINGS)).optional(),
    /** Frames per second of the clip in the atlas (`meta.animations`). Default 6. */
    fps: z.number().positive().max(60).optional(),
    /** Whether the clip repeats. Default true. */
    loop: z.boolean().optional(),
  }),
  z.object({
    ...base,
    compose: z.literal('effect'),
    /** The effect, e.g. "small candle flame". It is drawn alone, with no object that carries it. */
    subject: z.string().min(1),
    /** Frames of the clip, `f01` to `f08`. */
    frames: z.number().int().min(4).max(8).default(8),
    /** `true`: the clip repeats with no jump. `false`: it plays once, from its start to nothing. */
    loop: z.boolean().default(true),
    fps: z.number().positive().max(60).default(12),
    /**
     * How a game draws it. `add`: light on what is behind it (flame, sparks,
     * glow, magic). `alpha`: over what is behind it (steam, pale smoke, dust).
     */
    blend: z.enum(['add', 'alpha']).default('add'),
    /** The point that stays in place in every frame: the base of a flame, or the centre of a burst. */
    anchor: z.enum(['bottom', 'center']).default('bottom'),
    /**
     * Images of `frames` frames each. A loop is made from more frames than it
     * has, so the default is 2 for a loop and 1 for a clip that plays once.
     */
    takes: z.number().int().min(1).max(3).optional(),
  }),
  z.object({
    ...base,
    compose: z.literal('backdrop'),
    subject: z.string().min(1),
    /** Generation aspect, and the declared aspect of the final PNG. */
    aspect: z.enum(['1:1', '2:1', '3:1', '16:9', '9:16']).default('3:1'),
    seamless: z.boolean().default(true),
  }),
  z.object({
    ...base,
    compose: z.literal('texture'),
    /** The material, e.g. "short mossy grass". */
    subject: z.string().min(1),
    /** `ground` is seen from above, `wall` from the front. */
    surface: z.enum(['ground', 'wall']).default('ground'),
    /** How much of the slow light changes `final` removes, 0 to 1. They repeat with the texture and show as a grid. */
    flatten: z.number().min(0).max(1).default(0.7),
    /** One more image: `gen` edits the joins of the texture. For a pattern that the seam cut breaks, such as bricks. */
    repair: z.boolean().default(false),
    /**
     * A surface that moves: water, lava, fog, a waterfall. `pack` makes the
     * frames of a loop from the texture (`ops/surface.ts`) and writes them
     * beside it. No frame is generated.
     */
    animate: z
      .object({
        /** Frames of the loop. */
        frames: z.number().int().min(2).max(16).default(4),
        /** Length of the loop. */
        periodMs: z.number().positive().default(1200),
        /** Tiles the picture moves during the loop, on x and y. `[0, 1]` on a `wall` is a waterfall. */
        flow: z.tuple([z.number().int(), z.number().int()]).default([0, 0]),
        /** How far the ripples move a pixel, as a share of the tile. */
        ripple: z.number().min(0).max(0.2).default(0.02),
        /** How much the ripples change the brightness, 0 to 1. */
        shimmer: z.number().min(0).max(1).default(0),
        /** Ripples across one tile. */
        cells: z.number().int().min(1).max(16).default(3),
        /** `pack` also writes `<target>-caustics.png`: the net of light lines of shallow water, to draw as light over it. */
        caustics: z.boolean().default(false),
      })
      .optional(),
  }),
  z.object({
    ...base,
    compose: z.literal('tileset'),
    view: z.enum(['top-down', 'front', 'side', 'isometric']).default('top-down'),
    /** The texture on the set corners of a tile (`<target>/<asset>`). On a side view, the solid ground. */
    upper: assetRef.optional(),
    /** The texture on the other corners. Not on a side view: they are empty. */
    lower: assetRef.optional(),
    /** What the model draws where the two meet. Without it nothing is generated. */
    edge: z.string().min(1).optional(),
    shape: z.enum(['round', 'square']).default('round'),
    /** `front`: the texture on the front of the raised area. */
    face: assetRef.optional(),
    /** `front`: how tall the face is, in tiles. */
    height: z.number().min(0.2).max(6).default(0.4),
    /** `isometric`: the top-down tileset to project (its target name). */
    source: nameSchema.optional(),
    /** `isometric`: a texture for the sides of one more tile, `block`, raised by `depth`. */
    side: assetRef.optional(),
    /**
     * `top-down`: the tiles have only the `upper` material, and their other
     * corners are empty. A game draws them over another layer, such as a
     * shore over a water texture that moves. Not with `lower` or `edge`.
     */
    overlay: z.boolean().default(false),
    /** Height of the `block` tile, in board units. */
    depth: z.number().positive().default(0.5),
  }),
  z.object({
    ...base,
    compose: z.literal('iso-wall'),
    /** The front-facing panel both walls are made from (`<target>/<asset>`). */
    base: assetRef,
    /** Length of the wall in grid cells. `height` is its height in board units. */
    length: z.number().positive().multipleOf(0.5),
    /** How much darker the left wall is, 0 to 1. The light comes from the upper left, so the left wall faces away from it. */
    shade: z.number().min(0).max(0.9).default(0.12),
  }),
  z.object({
    ...base,
    compose: z.literal('layer'),
    /** The cut asset every layer is drawn on (`<target>/<asset>`). */
    base: assetRef,
    /** Short description of the base, for the prompt ("a round blob critter body"). */
    subject: z.string().min(1),
    /**
     * One overlay per entry. Each is generated as an edit of the base, then
     * registered to the base silhouette and differenced against it, so only
     * the new pixels remain. The output shares the base's scale and pivot.
     */
    layers: z
      .array(
        z.object({
          id: nameSchema,
          /** What to add, e.g. "a white chef coat". */
          label: z.string().min(1),
          /** Per-layer base, e.g. the back view for a back-facing layer. */
          base: assetRef.optional(),
        }),
      )
      .min(1)
      .max(12),
    /** Colour the base is shown in to the model, so a white overlay differs from it. */
    baseTint: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#8FB3E0'),
    /** Colour distance above which a pixel inside the base counts as new. */
    diffThreshold: z.number().min(1).default(64),
    /** Draw order in the combination preview. Higher draws on top. */
    order: z.number().default(0),
  }),
  z.object({
    ...base,
    compose: z.literal('parts'),
    subject: z.string().min(1),
    /** Output names in detected reading order; defaults to slugified part labels. */
    names: z.array(nameSchema).optional(),
    /**
     * A cut asset of another target (`<target>/<asset>`) showing the assembled
     * character. The sheet is generated as an edit of it, so the parts match.
     */
    reference: z.string().regex(/^[a-z0-9-]+\/[a-z0-9-]+$/).optional(),
    /**
     * Assemble the parts into a skeleton. `root` is the part every other part
     * hangs from (the torso); it is written as the plate. Each bone gives its
     * `joint` in its own final px and `at`, where that joint sits in its
     * parent's final px. `final` writes `part` (position, joint, parent, z,
     * motion) like a split, so `pack` and the game read both the same way.
     */
    rig: z
      .object({
        root: nameSchema,
        /** The root's pivot in its final px: where it turns and squashes (the hips). Default: its bottom centre. */
        pivot: z.tuple([z.number(), z.number()]).optional(),
        bones: z.record(
          nameSchema,
          z.object({
            joint: z.tuple([z.number(), z.number()]),
            at: z.tuple([z.number(), z.number()]),
            parent: nameSchema.optional(),
            /** Not attached to the root: it stays put when the root moves (feet on the ground). */
            planted: z.boolean().optional(),
            /** Mirror the part left to right (a limb drawn for the other side). `joint` stays in the drawn part's px. */
            mirror: z.boolean().optional(),
            z: z.number(),
            material: z.string().optional(),
            motion: z.object({ rest: planMotion.optional(), use: planMotion.optional(), gust: planMotion.optional() }).optional(),
          }),
        ),
        /**
         * Keyframed clips (`idle`, `attack`, ...). Each key gives a part's pose at `t` ms:
         * `a` degrees about its joint, `dx`/`dy` px, `sx`/`sy` scale about its joint.
         * A missing channel is the rest pose. Keys ease in and out. Written to the
         * root part's `part.animations`.
         */
        animations: rigAnimations.optional(),
      })
      .optional(),
    /**
     * Height of each part as a fraction of the kind height, by output name.
     * Every skin then gets identical proportions, whatever the model drew.
     */
    proportions: z.record(z.string(), z.number().positive()).optional(),
    /**
     * Scale every part by ONE factor, chosen so this part reaches its
     * proportion. Keeps outline weight identical across parts; the model's
     * relative sizes are kept as drawn. A part that also has its own entry
     * in `proportions` gets that height instead; set `stroke` to keep its
     * outline even with the rest.
     */
    uniformFrom: z.string().optional(),
    rigType: z.enum(['mascot', 'humanoid', 'quadruped', 'floating', 'machine']).default('mascot'),
    parts: z
      .array(z.object({ label: z.string().min(1), required: z.boolean().default(true), pivotHint: z.string().optional() }))
      .min(2),
    animations: z.array(z.string()).default(['idle']),
  }),
  z.object({
    ...base,
    compose: z.literal('puppet'),
    /** The approved character (`<target>/<asset>`). The body and every limb are drawn on its canvas, at its scale. */
    base: assetRef,
    /** Short description of the character, for the prompts ("a round elf ranger in a green hood"). */
    subject: z.string().min(1),
    /**
     * The parts that move. One edit removes them all from the character and
     * gives `body`. Each limb is then cut from the approved art: it is what
     * the edit removed. An entry can be only the id ("left-arm"), which says
     * where the limb is. Left and right are the sides of the image.
     * Outputs: `body`, then each limb.
     */
    limbs: z
      .array(
        z.preprocess((limb) => (typeof limb === 'string' ? { id: limb } : limb), z.object({
          id: nameSchema,
          /** What to remove or draw, e.g. "the front arm with its hand". Default: made from the id. */
          label: z.string().min(1).optional(),
          /** Draw order. The body is 0; a negative value draws behind it. Default: behind, or in front when the limb lies over the body. */
          z: z.number().optional(),
          /** Draw the limb in an edit of its own instead of cutting it from the approved art. For a limb that another part hides. */
          draw: z.boolean().optional(),
          /** The id of a limb with `draw`. This limb is that one flipped left to right, so it needs no edit. For a character seen from the front. */
          mirror: nameSchema.optional(),
          /** The limb does not touch the body (a floating hand). */
          floating: z.boolean().optional(),
          /** The limb this one hangs from. Default: the body. */
          parent: nameSchema.optional(),
          /** Not attached to the body: it stays put when the body moves (feet on the ground). */
          planted: z.boolean().optional(),
          /** The joint, as fractions (0..1) of the base's final PNG. Default: the centre of the overlap with its parent. */
          joint: z.tuple([z.number(), z.number()]).optional(),
          /**
           * Where the limb is, when the id does not find it: the box
           * (x, y, width, height) that holds it, as fractions (0..1) of the
           * base's final PNG. The limb is what the body edit removed there.
           */
          cut: z.tuple([z.number(), z.number(), z.number().positive(), z.number().positive()]).optional(),
          material: z.string().optional(),
          motion: z.object({ rest: planMotion.optional(), use: planMotion.optional(), gust: planMotion.optional() }).optional(),
        }).refine((limb) => !(limb.draw && limb.cut), 'set "draw" or "cut", not both').refine((limb) => !(limb.mirror && (limb.draw || limb.cut)), '"mirror" replaces "draw" and "cut"').transform((limb) => ({ ...limb, label: limb.label ?? limbLabel(limb.id) }))),
      )
      .min(1)
      .max(8),
    /** The colour the body is shown in for a limb edit. Default: the colour farthest from the character's own. */
    marker: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
    /** Colour distance from the marker above which a pixel of a limb edit is limb. */
    diffThreshold: z.number().min(1).default(64),
    /** Where the body turns and squashes, as fractions (0..1) of the base's final PNG. Default: its bottom centre. Use its middle for `flip`. */
    pivot: z.tuple([z.number(), z.number()]).optional(),
    /**
     * One end of the body that bends along a curve (a fish tail) instead of
     * turning at a joint. It stays in the body's art, so it has no seam.
     */
    bend: z
      .object({
        /** Its name in the clips. A key's `a` is the turn at the tip, in degrees. */
        id: nameSchema.default('tail'),
        /** Where the bend starts and where it ends, as fractions (0..1) of the base's final PNG. */
        from: z.tuple([z.number(), z.number()]),
        to: z.tuple([z.number(), z.number()]),
        /** How much later the tip moves than the start, so a swing runs down the tail. */
        lagMs: z.number().min(0).default(220),
      })
      .refine((bend) => Math.hypot(bend.to[0] - bend.from[0], bend.to[1] - bend.from[1]) >= 0.05, '"from" and "to" must be apart')
      .optional(),
    /**
     * Other art for a limb, in the same place: closed eyes, another mouth.
     * Each one is an edit of the approved character, and only the pixels that
     * the edit changed on the limb are used. Outputs: one per entry.
     */
    faces: z.array(z.object({ id: nameSchema, label: z.string().min(1), limb: nameSchema.default('head') })).max(6).default([]),
    /**
     * Turn this front view and a side view of the same character into each
     * other. `side` is a puppet target that comes first. `face` is the face
     * both show while the views change.
     */
    turn: z.object({ side: nameSchema, face: nameSchema.optional(), durationMs: z.number().min(200).default(960) }).optional(),
    /** Clips by name: a preset (`breathe`, `swim`, `walk`, `wave`, `hop`, `flip`), or keys as in `rig.animations` of a `parts` target. The root is `body`. */
    animations: puppetAnimations.default({ idle: 'breathe' }),
  }),
  z.object({
    ...base,
    compose: z.literal('split'),
    /** The approved asset to split (`<target>/<asset>`). Its final PNG sets the canvas every output is measured in. */
    base: assetRef,
    /** Short description of the base, for the prompts ("a small shrine hall"). */
    subject: z.string().min(1),
    /**
     * Optional. What to remove from the base in an edit ("the three paper
     * strips"). The edit fills the base behind `fill` pieces, so a moving
     * piece shows drawn art behind it and not a hole.
     */
    plate: z.string().min(1).optional(),
    /**
     * Optional. New things drawn onto the base, one edit each, found by
     * difference like a `layer` overlay. Each becomes an output named by
     * its id. Pieces can be cut from it with `from`.
     */
    add: z
      .array(
        z.object({
          id: nameSchema,
          label: z.string().min(1),
          /** Write what is left of the add after its pieces are cut, as a still output. Set false when the edit also changed things you do not want (a redrawn rope). Default true. */
          rest: z.boolean().default(true),
        }),
      )
      .max(6)
      .default([]),
    /** Colour the base is shown in for an `add` edit. */
    baseTint: z.string().regex(/^#[0-9a-fA-F]{6}$/).default('#8FB3E0'),
    /** Colour distance above which a pixel of an `add` edit counts as new. */
    diffThreshold: z.number().min(1).default(64),
    /** Px of a piece kept in the plate along each cut, so a joint never shows a gap. Default 2. */
    seam: z.number().int().min(0).max(8).default(2),
    /**
     * Atlas px per CSS px of the base final the piece coordinates were measured
     * on. `final` scales `box`, `poly`, `seeds`, `joint` and `cap` by the base's
     * current scale over this one, so a base re-exported at another scale keeps
     * its pieces. Default 2: pieces written before this field.
     */
    pieceScale: z.number().positive().optional(),
    /**
     * The movable pieces. Coordinates are in px of the base's final PNG,
     * from its top-left. A piece is cut by mask from the base (or from an
     * `add` output), so it keeps the approved look.
     */
    pieces: z
      .array(
        z.object({
          id: nameSchema,
          /** `base` (default) or the id of an `add` entry. */
          from: z.string().optional(),
          /** Only pixels inside this box: `[x0, y0, x1, y1]`. */
          box: z.tuple([z.number(), z.number(), z.number(), z.number()]).optional(),
          /** Only pixels inside this polygon: `[[x, y], ...]`. Combined with `box` when both are set. */
          poly: z.array(z.tuple([z.number(), z.number()])).min(3).optional(),
          /** Only pixels within `tolerance` of one of these colours. */
          colors: z.array(z.string().regex(/^#[0-9a-fA-F]{6}$/)).optional(),
          tolerance: z.number().min(1).default(60),
          /** Never pixels within `tolerance` of one of these colours (a trunk under a canopy). */
          except: z.array(z.string().regex(/^#[0-9a-fA-F]{6}$/)).optional(),
          /** Keep only the connected region(s) that hold these points. */
          seeds: z.array(z.tuple([z.number(), z.number()])).optional(),
          /** Fill holes inside the selection (a crest on a lantern). Default true. */
          fillHoles: z.boolean().default(true),
          /**
           * What the base keeps under the piece:
           * - `detach`: nothing. For a piece with only air behind it (a lantern on a hook).
           * - `cover`: everything. For motion that never uncovers the piece's own place (a flicker, a stretch).
           * - `fill`: the `plate` edit. For a piece in front of other art (paper strips on a door).
           */
          mode: z.enum(['detach', 'cover', 'fill']).default('detach'),
          /** The point the piece turns and scales about, in base px: a hook, a stem, a hinge. */
          joint: z.tuple([z.number(), z.number()]),
          /**
           * Joint cap radius in base px. The parent (or the plate, for a piece with no parent)
           * keeps the piece's pixels within this distance of the joint, so a shoulder or elbow
           * stays closed when the piece turns. Set it to about half the limb's width.
           */
          cap: z.number().min(0).optional(),
          /** Draw order among the outputs. The plate is 0. Negative draws behind it. Default: list order from 1. */
          z: z.number().optional(),
          /** Another piece this one hangs from: it moves with it (a clapper on a bell). */
          parent: z.string().optional(),
          /** A material of `rig.materials` in `ukiyo.json`: how the piece moves. Written to the atlas as `part.rig`. */
          material: z.string().optional(),
          /** Per-piece override of the material's motion, e.g. `{ "use": { "kind": "swing", "amount": [-9, -9] } }`. */
          motion: z
            .object({ rest: planMotion.optional(), use: planMotion.optional(), gust: planMotion.optional() })
            .optional(),
          /** `ukiyo plan` keeps this piece as it is. */
          locked: z.boolean().optional(),
        }),
      )
      .min(1)
      .max(16),
    /** How the plan was made. `ukiyo plan` writes it; `locked: true` keeps the whole target as it is. */
    plan: z
      .object({
        /** Made by `ukiyo plan` (`auto`) or by hand. */
        source: z.enum(['auto', 'hand']).default('hand'),
        /** The base's complexity score when it was planned. */
        score: z.number().optional(),
        locked: z.boolean().optional(),
      })
      .optional(),
  }),
]);

export const manifestSchema = z.array(targetSchema);

export type Target = z.infer<typeof targetSchema>;
export type Manifest = Target[];

export type LayerTarget = Extract<Target, { compose: 'layer' }>;
export type EffectTarget = Extract<Target, { compose: 'effect' }>;

/** The images an effect is made from: a loop needs more frames than it has. */
export function effectTakes(target: EffectTarget): number {
  return target.takes ?? (target.loop ? 2 : 1);
}
export type SplitTarget = Extract<Target, { compose: 'split' }>;
export type PuppetTarget = Extract<Target, { compose: 'puppet' }>;
export type TextureTarget = Extract<Target, { compose: 'texture' }>;
export type TilesetTarget = Extract<Target, { compose: 'tileset' }>;
export type IsoWallTarget = Extract<Target, { compose: 'iso-wall' }>;
/** A target that is made from the art of its `base`. */
export type DerivedTarget = LayerTarget | SplitTarget | PuppetTarget;

export function isDerived(target: Target): target is DerivedTarget {
  return target.compose === 'layer' || target.compose === 'split' || target.compose === 'puppet';
}

/** Textures and tilesets. They fill their frame, and `pack` writes each one to its own files. */
export function isTileArt(target: Target): target is TextureTarget | TilesetTarget {
  return target.compose === 'texture' || target.compose === 'tileset';
}

/** An isometric room: a floor with two back walls. Only an isometric backdrop has a `footprint` (`checkViews`). */
export function isRoom(target: Target): boolean {
  return target.compose === 'backdrop' && target.footprint !== undefined;
}

/** The targets a tileset is made from: its textures, or the top-down tileset and the side texture of an isometric one. */
export function tileSources(target: TilesetTarget): string[] {
  return [...(target.source ? [target.source] : []), ...[target.upper, target.lower, target.face, target.side].flatMap((ref) => (ref ? [splitRef(ref)[0]] : []))];
}

/** The target and the asset of a `<target>/<asset>` reference. */
export function splitRef(ref: string): [target: string, asset: string] {
  return ref.split('/') as [string, string];
}

/** The atlas frame name of an asset. Single, backdrop and texture targets are named by target only. */
export function frameName(target: Target, asset: string): string {
  return target.compose === 'single' || target.compose === 'backdrop' || target.compose === 'texture' ? target.target : `${target.target}/${asset}`;
}

export function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'asset';
}

/**
 * Outputs of a `split` target: `plate` (the base without its moving pieces)
 * when a piece is taken out of the base, each `add` overlay, then each piece.
 */
export function splitOutputs(target: SplitTarget): string[] {
  const fromBase = target.pieces.some((piece) => (piece.from ?? 'base') === 'base' && piece.mode !== 'cover');
  return [...(fromBase || target.plate ? ['plate'] : []), ...target.add.filter((entry) => entry.rest).map((entry) => entry.id), ...target.pieces.map((piece) => piece.id)];
}

/** Frame px for each CSS px a game draws: a 3x phone. */
export const DRAWN_RATIO = 3;

/** The px the longest side of a frame needs for the target's `drawn` size, or undefined without `drawn`. */
export function drawnFloor(target: Target): number | undefined {
  return target.drawn === undefined ? undefined : Math.ceil(target.drawn * DRAWN_RATIO);
}

/** The output asset names a target produces, in order. */
export function assetNames(target: Target): string[] {
  switch (target.compose) {
    case 'sheet':
      return target.names ?? target.assets.map(slugify);
    case 'strip':
      return target.frames;
    case 'effect':
      return Array.from({ length: target.frames }, (_, i) => `f${String(i + 1).padStart(2, '0')}`);
    case 'parts':
      return target.names ?? target.parts.map((part) => slugify(part.label));
    case 'layer':
      return target.layers.map((layer) => layer.id);
    case 'split':
      return splitOutputs(target);
    case 'puppet':
      return ['body', ...target.limbs.map((limb) => limb.id), ...target.faces.map((face) => face.id)];
    case 'tileset':
      return [...TILE_NAMES, ...(target.view === 'front' ? faceNames(target.height) : []), ...(target.side ? [BLOCK] : [])];
    case 'iso-wall':
      return ['left', 'right'];
    case 'single':
    case 'backdrop':
    case 'texture':
      return [target.target];
  }
}

/** Refuses a tileset whose sources or fields do not fit its view. */
function checkTilesets(manifest: Manifest): void {
  const at = new Map(manifest.map((t, i) => [t.target, i]));
  for (const target of manifest) {
    // A character is cut from its background, and a tile has none.
    const refs = target.compose === 'layer' ? [target.base, ...target.layers.map((l) => l.base)] : target.compose === 'split' || target.compose === 'puppet' ? [target.base] : target.compose === 'strip' ? [target.character] : target.compose === 'parts' ? [target.reference] : [];
    for (const ref of refs) {
      const owner = ref ? manifest[at.get(splitRef(ref)[0]) ?? -1] : undefined;
      if (owner && isTileArt(owner)) throw new Error(`Target "${target.target}": "${ref}" is a ${owner.compose} output. Use a character or a prop.`);
    }
    if (target.compose !== 'tileset') continue;
    const head = `Tileset target "${target.target}"`;
    const need = (field: 'upper' | 'lower' | 'face' | 'source') => {
      if (!target[field]) throw new Error(`${head}: view "${target.view}" needs "${field}"`);
    };
    const refuse = (...fields: ('upper' | 'lower' | 'face' | 'edge' | 'source' | 'side')[]) => {
      for (const field of fields) if (target[field]) throw new Error(`${head}: view "${target.view}" does not take "${field}"`);
    };
    if (target.drawn !== undefined) throw new Error(`${head}: remove "drawn". Set it on the textures.`);
    if (target.tint) throw new Error(`${head}: remove "tint". A tint colours both materials.`);
    if (target.view === 'isometric') {
      need('source');
      refuse('upper', 'lower', 'face', 'edge');
    } else {
      need('upper');
      refuse('source', 'side');
      if (target.overlay && target.view !== 'top-down') throw new Error(`${head}: "overlay" is for view "top-down"`);
      if (target.overlay && (target.lower || target.edge)) throw new Error(`${head}: an overlay has no "lower" and no "edge": its other corners are empty`);
      if (target.view === 'side') refuse('lower');
      else if (!target.overlay) need('lower');
      if (target.view === 'front') need('face');
      else refuse('face');
    }
    for (const field of ['source', 'upper', 'lower', 'face', 'side'] as const) {
      const ref = target[field];
      if (!ref) continue;
      const owner = manifest[at.get(ref.split('/')[0]!) ?? -1];
      if (!owner) throw new Error(`${head}: "${field}" target "${ref}" is not in the manifest`);
      if (at.get(owner.target)! >= at.get(target.target)!) throw new Error(`${head} must come after "${owner.target}" in the manifest`);
      if (field === 'source') {
        if (owner.compose !== 'tileset' || owner.view !== 'top-down') throw new Error(`${head}: "source" must name a top-down tileset`);
      } else if (owner.compose !== 'texture' || splitRef(ref)[1] !== owner.target) throw new Error(`${head}: "${field}" must be a texture, as "<texture>/<texture>"`);
    }
  }
}

/** Refuses an iso-wall whose base cannot be a wall panel, and a target that uses a wall as its character or base. */
function checkWalls(manifest: Manifest): void {
  const at = new Map(manifest.map((t, i) => [t.target, i]));
  for (const target of manifest) {
    const refs = target.compose === 'layer' ? [target.base, ...target.layers.map((l) => l.base)] : target.compose === 'split' || target.compose === 'puppet' ? [target.base] : target.compose === 'strip' ? [target.character] : target.compose === 'parts' ? [target.reference] : [];
    for (const ref of refs) {
      if (ref && manifest[at.get(splitRef(ref)[0]) ?? -1]?.compose === 'iso-wall') throw new Error(`Target "${target.target}": "${ref}" is an iso-wall output. Use a character or a prop.`);
    }
    if (target.compose !== 'iso-wall') continue;
    const head = `Iso-wall target "${target.target}"`;
    const [name, asset] = splitRef(target.base);
    const owner = manifest[at.get(name) ?? -1];
    if (!owner) throw new Error(`${head}: base target "${name}" is not in the manifest`);
    if (!assetNames(owner).includes(asset)) throw new Error(`${head}: "${name}" has no asset "${asset}"`);
    if (at.get(name)! >= at.get(target.target)!) throw new Error(`${head} must come after its base target "${name}" in the manifest`);
    if (owner.compose !== 'single' && owner.compose !== 'backdrop' && owner.compose !== 'texture' && owner.compose !== 'sheet') throw new Error(`${head}: base "${target.base}" is a ${owner.compose} output. Use a panel from a single, sheet, backdrop or texture target.`);
    if (target.drawn !== undefined) throw new Error(`${head}: remove "drawn". Set it on the base target.`);
    if (target.width !== undefined) throw new Error(`${head}: remove "width". "length" sets the width.`);
  }
}

/** `group` had the name `game` in older manifests. A target with `game` and no `group` gets `group`, at the same position. */
function renameGame(target: unknown): unknown {
  if (!target || typeof target !== 'object' || Array.isArray(target) || !('game' in target) || 'group' in target) return target;
  return Object.fromEntries(Object.entries(target).map(([key, value]) => [key === 'game' ? 'group' : key, value]));
}

export function loadManifest(manifestPath: string): Manifest {
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Manifest not found: ${manifestPath}`);
  }
  const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as unknown;
  const parsed = manifestSchema.safeParse(Array.isArray(raw) ? raw.map(renameGame) : raw);
  if (!parsed.success) {
    throw new Error(`Invalid manifest ${manifestPath}:\n${parsed.error.issues.map((i) => `  [${i.path.join('.')}] ${i.message}`).join('\n')}`);
  }
  const seen = new Set<string>();
  checkTilesets(parsed.data);
  checkWalls(parsed.data);
  for (const target of parsed.data) {
    if (seen.has(target.target)) {
      throw new Error(`Duplicate target "${target.target}" in manifest`);
    }
    seen.add(target.target);
    if (target.particles && !['sheet', 'single', 'strip', 'effect'].includes(target.compose)) {
      throw new Error(`Target "${target.target}": remove "particles". Particles are the art of a sheet, single, strip or effect target.`);
    }
    if (target.maps?.length && (target.compose === 'texture' || target.compose === 'tileset' || target.compose === 'iso-wall')) {
      throw new Error(`Target "${target.target}": remove "maps". A ${target.compose} target has its own files, and \`pack\` makes maps for atlas frames only.`);
    }
    if (target.maps?.includes('shadow') && ['split', 'puppet', 'layer', 'parts'].includes(target.compose)) {
      throw new Error(`Target "${target.target}": remove "shadow" from "maps". Each piece of a ${target.compose} target would get its own shadow.${'base' in target ? ' Set it on the base target.' : ''}`);
    }
    if (target.drawn !== undefined && (target.compose === 'split' || target.compose === 'puppet')) {
      throw new Error(`Target "${target.target}": remove "drawn". A ${target.compose} target takes the scale of its base. Set "drawn" on the base target.`);
    }
  }
  for (const target of parsed.data) {
    const count = target.compose === 'sheet' ? target.assets.length : target.compose === 'parts' ? target.parts.length : undefined;
    const names = target.compose === 'sheet' || target.compose === 'parts' ? target.names : undefined;
    if (names && names.length !== count) throw new Error(`Target "${target.target}": "names" has ${names.length} entries for ${count} ${target.compose === 'sheet' ? 'assets' : 'parts'}`);
    if (target.compose === 'split' || target.compose === 'puppet') continue;
    // Each output is a file, so two outputs with one name overwrite each other.
    const twice = assetNames(target).find((name, i, all) => all.indexOf(name) !== i);
    if (twice) throw new Error(`Target "${target.target}": output "${twice}" is named twice. ${target.compose === 'sheet' || target.compose === 'parts' ? 'Set "names" to give each one its own name.' : 'Give each one its own name.'}`);
  }
  for (const target of parsed.data) {
    if (target.compose !== 'split') continue;
    const [name, asset] = splitRef(target.base);
    const owner = parsed.data.find((t) => t.target === name);
    if (!owner) throw new Error(`Split target "${target.target}": base target "${name}" is not in the manifest`);
    if (!assetNames(owner).includes(asset)) throw new Error(`Split target "${target.target}": "${name}" has no asset "${asset}"`);
    if (parsed.data.indexOf(owner) > parsed.data.indexOf(target)) throw new Error(`Split target "${target.target}" must come after its base target "${name}" in the manifest`);
    const ids = new Set<string>();
    for (const id of assetNames(target)) {
      if (ids.has(id)) throw new Error(`Split target "${target.target}": output "${id}" is named twice`);
      ids.add(id);
    }
    const adds = new Set(target.add.map((entry) => entry.id));
    const pieces = new Set(target.pieces.map((piece) => piece.id));
    for (const piece of target.pieces) {
      if (piece.from && piece.from !== 'base' && !adds.has(piece.from)) throw new Error(`Split target "${target.target}": piece "${piece.id}" is cut from "${piece.from}", which is not an add id`);
      if (piece.mode === 'fill' && !target.plate) throw new Error(`Split target "${target.target}": piece "${piece.id}" is mode "fill" but the target has no plate`);
      if (piece.parent && !pieces.has(piece.parent)) throw new Error(`Split target "${target.target}": piece "${piece.id}" hangs from "${piece.parent}", which is not a piece`);
    }
  }
  for (const target of parsed.data) {
    const ref = target.compose === 'puppet' ? target.base : target.compose === 'strip' ? target.character : undefined;
    if (!ref) continue;
    const head = target.compose === 'puppet' ? `Puppet target "${target.target}": base` : `Strip target "${target.target}": character`;
    const [name, asset] = splitRef(ref);
    const owner = parsed.data.find((t) => t.target === name);
    if (!owner) throw new Error(`${head} target "${name}" is not in the manifest`);
    if (!assetNames(owner).includes(asset)) throw new Error(`${head}: "${name}" has no asset "${asset}"`);
    if (parsed.data.indexOf(owner) >= parsed.data.indexOf(target)) throw new Error(`${head} target "${name}" must come before it in the manifest`);
    if (isDerived(owner) || owner.compose === 'backdrop') throw new Error(`${head} "${ref}" is a ${owner.compose} output. Use a whole character from a single, sheet or strip target.`);
    if (target.compose !== 'puppet') continue;
    const ids = new Set(['body']);
    for (const limb of target.limbs) {
      if (ids.has(limb.id)) throw new Error(`Puppet target "${target.target}": output "${limb.id}" is named twice`);
      ids.add(limb.id);
    }
    for (const limb of target.limbs) {
      // A chain of parents must end at the body.
      const seen = new Set<string>();
      for (let at: string | undefined = limb.id; at; at = target.limbs.find((l) => l.id === at)?.parent) {
        if (!ids.has(at) || at === 'body') throw new Error(`Puppet target "${target.target}": limb "${limb.id}" hangs from "${at}", which is not a limb. Leave out "parent" for the body.`);
        if (seen.has(at)) throw new Error(`Puppet target "${target.target}": the parents of limb "${limb.id}" form a loop`);
        seen.add(at);
      }
    }
    const byId = new Map(target.limbs.map((limb) => [limb.id, limb]));
    const needs = (id: string, trail: string[]): void => {
      if (trail.includes(id)) throw new Error(`Puppet target "${target.target}": "mirror" and "parent" form a loop at limb "${id}"`);
      const limb = byId.get(id)!;
      for (const next of [limb.parent, limb.mirror]) if (next) needs(next, [...trail, id]);
    };
    for (const limb of target.limbs) {
      if (limb.mirror && !byId.get(limb.mirror)?.draw) throw new Error(`Puppet target "${target.target}": limb "${limb.id}" mirrors "${limb.mirror}", which is not a limb with "draw"`);
    }
    for (const limb of target.limbs) needs(limb.id, []);
    const faces = new Map<string, string>();
    for (const face of target.faces) {
      if (!byId.has(face.limb)) throw new Error(`Puppet target "${target.target}": face "${face.id}" is for "${face.limb}", which is not a limb`);
      if (ids.has(face.id) || faces.has(face.id)) throw new Error(`Puppet target "${target.target}": output "${face.id}" is named twice`);
      faces.set(face.id, face.limb);
    }
    if (target.turn) {
      const { side: name, face } = target.turn;
      const side = parsed.data.find((t) => t.target === name);
      if (side?.compose !== 'puppet' || parsed.data.indexOf(side) >= parsed.data.indexOf(target)) throw new Error(`Puppet target "${target.target}": "turn.side" must name a puppet target that comes before it`);
      for (const view of [side, target]) {
        if (!headOf(view.limbs.map((limb) => limb.id))) throw new Error(`Puppet target "${target.target}": a turn needs a limb with "head" in its id on "${view.target}"`);
        if (face && !view.faces.some((f) => f.id === face)) throw new Error(`Puppet target "${target.target}": "${view.target}" has no face "${face}" for the turn`);
      }
    }
    if (target.bend) {
      if (faces.has(target.bend.id)) throw new Error(`Puppet target "${target.target}": the bend "${target.bend.id}" has the name of an output`);
      if (ids.has(target.bend.id)) throw new Error(`Puppet target "${target.target}": the bend "${target.bend.id}" has the name of an output`);
      ids.add(target.bend.id);
    }
    for (const [clip, value] of Object.entries(target.animations)) {
      if (typeof value === 'string') continue;
      for (const id of Object.keys(value.keys)) if (!ids.has(id)) throw new Error(`Puppet target "${target.target}": animation "${clip}" moves "${id}", which is not an output or the bend`);
      for (const [limb, keys] of Object.entries(value.faces ?? {})) {
        for (const { id } of keys) if (id && faces.get(id) !== limb) throw new Error(`Puppet target "${target.target}": animation "${clip}" shows "${id}", which is not a face of "${limb}"`);
      }
    }
  }
  for (const target of parsed.data) {
    if (target.compose !== 'layer') continue;
    for (const ref of [target.base, ...target.layers.map((l) => l.base).filter((b): b is string => Boolean(b))]) {
      const [name, asset] = splitRef(ref);
      const owner = parsed.data.find((t) => t.target === name);
      if (!owner) throw new Error(`Layer target "${target.target}": base target "${name}" is not in the manifest`);
      if (!assetNames(owner).includes(asset)) throw new Error(`Layer target "${target.target}": "${name}" has no asset "${asset}"`);
      if (parsed.data.indexOf(owner) > parsed.data.indexOf(target)) {
        throw new Error(`Layer target "${target.target}" must come after its base target "${name}" in the manifest`);
      }
    }
  }
  return parsed.data;
}

export function exampleManifest(view: 'front' | 'isometric' = 'front'): Manifest {
  if (view === 'isometric') {
    return [
      { target: 'counter', kind: 'furniture', compose: 'single', group: 'main', subject: 'a wooden cafe counter with a small till and a cake dome', footprint: [2, 1] },
      { target: 'props-1', kind: 'furniture', compose: 'sheet', group: 'main', category: 'Cafe furniture', assets: ['round stool', 'potted fern', 'wooden crate', 'square side table'], footprint: [1, 1] },
      { target: 'guest-fox', kind: 'visitor', compose: 'strip', group: 'main', subject: 'a small round fox in a knitted scarf', frames: ['idle-se', 'idle-ne'], facings: ['se', 'ne'] },
      { target: 'wall-panel', kind: 'wall', compose: 'backdrop', group: 'main', subject: 'warm wood-panel cafe wall with one window', aspect: '1:1', seamless: true, width: 2 },
      { target: 'cafe-wall', kind: 'wall', compose: 'iso-wall', group: 'main', base: 'wall-panel/wall-panel', length: 3, shade: 0.12 },
    ];
  }
  return [
    {
      target: 'items-1',
      kind: 'item',
      compose: 'sheet',
      group: 'main',
      category: 'Cafe ingredients',
      assets: ['tea leaf', 'coffee bean', 'milk bottle', 'matcha tin', 'espresso cup', 'green tea cup'],
    },
    {
      target: 'guest-fox',
      kind: 'visitor',
      compose: 'strip',
      group: 'main',
      subject: 'a small round fox in a knitted scarf',
      frames: ['idle', 'step-a', 'step-b', 'sit'],
    },
    {
      target: 'counter',
      kind: 'furniture',
      compose: 'single',
      group: 'main',
      subject: 'a wooden cafe counter with a small till and a cake dome',
      height: 2.5,
    },
    {
      target: 'wall',
      kind: 'backdrop',
      compose: 'backdrop',
      group: 'main',
      subject: 'warm wood-panel cafe wall with one window and a shelf line',
      aspect: '3:1',
      seamless: true,
    },
  ];
}

export function writeManifest(manifestPath: string, manifest: Manifest): void {
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}
