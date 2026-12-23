# Manifest reference

`art/manifest.json` (path set by `manifest` in `ukiyo.json`) is a JSON array of
targets. A target is one generated image. It yields one or more assets.

## Common fields

| Field | Required | Meaning |
|---|---|---|
| `target` | yes | Unique id. Lowercase letters, digits, dashes. Output folder name. |
| `compose` | yes | `sheet`, `single`, `strip`, `effect`, `backdrop`, `parts`, `puppet`, `layer`, `split`, `texture`, `tileset`, `iso-wall`. |
| `kind` | yes | Key in `ukiyo.json` `kinds`. Sets default height, anchor and aspect. |
| `group` | no | Atlas group. Default field for `atlas.groupBy`. Older manifests use `game`, and ukiyo still reads it. |
| `height` | no | Override kind height, in board units. |
| `width` | no | Override kind width, in board units (backdrops, textures and tilesets). |
| `drawn` | no | The largest size in CSS px that any game draws this art at, on its longest side. See "Drawn size". Not allowed on `split`, `puppet` or `tileset`. On a `layer`, it raises the base export. |
| `aspect` | no | Override the kind's `aspect`: width:height of every final PNG of this target, e.g. `"16:9"`. For a backdrop this is also the generation aspect. |
| `notes` | no | Extra prompt lines for this target only. |
| `size` | no | Output size hint, `WxH`, multiples of 16. |
| `tint` | no | Tint channel (`fur`, `fabric`). Prompt asks for white and light-grey fills. `final` makes fills neutral and keeps the outline. The atlas frame gets `tint`. |
| `stroke` | no | Outline width in final atlas px. `final` redraws the dark outline on its inner side so it has this width after the resize, whatever the target's scale. Isolated dark marks (eyes) do not change. Thin fills keep at least half their depth. Use one value for targets drawn together. |
| `strokeColor` | no | Outline colour for `stroke`, `#RRGGBB`. Default: the target's own outline colour. |
| `view` | no | `front` or `isometric`. Overrides the kind's `view` and the project's `view`. A `tileset` has its own values. See "Isometric art". |
| `footprint` | no | Isometric `single`, `sheet` and `backdrop`. The ground area in grid cells, `[w, d]`. See "Isometric art". |
| `origin` | no | Isometric art. The pivot as fractions of the art's box, `[x, y]`. For a strip, the box covers the art of all frames. Overrides the pivot that `final` finds. |
| `rise` | no | With `footprint`. The height of the box in the guide image, in board units. For a room, the height of its walls. |
| `facing` | no | Isometric `single` and `strip`. The direction the subject faces: `se`, `sw`, `ne` or `nw`. |
| `background` | no | Generate and cut on this solid colour instead of the style background. |
| `references` | no | Reference images for this target: `<target>/<asset>` ids or file paths relative to `ukiyo.json`. An entry can be `{ "ref": "...", "role": "style" \| "proportions" \| "family" \| "character" }` to set its role in the prompt. See "References". |
| `referencesMode` | no | `add` (default): the list is added to the project anchors and automatic picks. `replace`: only this list. `none`: no reference images. `--ref` still adds to all three. |
| `maxReferences` | no | The most reference images per call for this target. Overrides `references.max`. |
| `tags` | no | Free labels. Automatic picks can match on a shared tag (`references.auto.match`). |
| `maps` | no | Maps that `pack` makes from the art for light at run time: `normal`, `emissive`, `shadow`. See "Effects". |
| `particles` | no | The art is particles. `pack` writes an emitter with the name of the target. On `sheet`, `single`, `strip` and `effect`. See "Effects". |

## Drawn size

`drawn` is the largest size in CSS px that any game draws the art at. Measure
it on the longest side of the frame. A phone draws 3 device px for each CSS
px, so a frame needs `drawn` x 3 px on its longest side. The atlas scale does
not change this floor.

- `final` exports the longest side at `drawn` x 3 px or more. When `height`
  (or `width`) gives a larger export, that export stays. When `drawn` gives the
  larger export, `final` uses it and prints one line.
- `final` fails the target when a frame has less real detail than `drawn` x 3
  px: the longest side times `detail`. The source is too small, and a larger
  export only enlarges it. The error names the fix from `ukiyo size`.
- `pack` refuses a frame under `drawn` x 3 px. For an enlarged frame (`detail`
  under 1), `pack` counts only the frame px times `detail`. The group is not
  packed, and the error gives the frame, the px it has, the px it needs and the
  fix.
- `pack` writes `source` on each frame: the most px the frame can have on its
  longest side from its source without enlarging it. A game guard uses it to
  tell whether `final --force` can fix a small frame, or the art must be
  generated again.
- `gen` refuses a target whose frames cannot reach `drawn` x 3 px from one
  image (see "Size per image"). `gen --allow-small` skips this check.

Per compose:

| Compose | What `drawn` measures |
|---|---|
| `single`, `backdrop`, `texture` | The one frame. |
| `sheet`, `strip` | Each frame. `final` uses one factor for all frames, so the assets keep their relative sizes. |
| `parts` | The reference part: `uniformFrom` when set, else the part with the longest side. `final` scales every part by the same factor. `pack` checks only the reference part, because the other parts use its scale. |
| `layer` | Each layer frame. A layer takes the scale of its base, so `final` of the base raises the base export until the layer reaches `drawn` x 3. It uses the ratio of the current base and layer finals. The first time, `final` of the layer fails and names the base: run `final --force` on the base, then on the layer. |
| `split` | Not allowed. A split takes the scale of its base. Set `drawn` on the base target. |
| `tileset` | Not allowed. A tileset has the px of its textures. Set the same `drawn` on each texture. |

```json
{ "target": "shrine-cat", "compose": "parts", "kind": "critter", "group": "critters",
  "subject": "a lucky cat", "parts": [ { "label": "body" }, { "label": "head" } ],
  "uniformFrom": "body", "proportions": { "body": 0.58 }, "drawn": 49 }
```

The shrine draws the body at most 49 CSS px across, so the body frame needs
147 px on its longest side.

### Size per image

The image provider returns about 1.57 MP whatever size you ask for: 1254x1254,
1536x1024, 1672x941 or 2172x724. A `size` hint only sets the side ratio, up to
3:1. All frames of a sheet, strip or parts target share one image, so each
frame gets a part of it:

| Layout | px per frame (longest side, about) |
|---|---|
| 1 frame, 1254x1254 | 900 |
| 2 frames in a row | 580 |
| 4 frames in a row, 1536x1024 | 350 |
| 6 assets in a grid, 1254x1254 | 370 |
| backdrop, 2172x724 | 2172 (the whole image) |
| texture, 1254x1254 | 1097 (the edges overlap by about 1/8) |

`ukiyo size [targets]` prints the estimate for each target and checks it
against `drawn` x 3. `ukiyo prompt` prints the same line under `SIZE`. When a
target is too small, the message names one fix:

- Fewer frames per image: split the target into targets of at most N frames.
- Above the provider cap, also with one frame per image: draw the art as a
  nine-slice or as tiles, split it into several targets, or lower `drawn`.

The limits are in `ukiyo.json` under `provider.limits`: `maxPixels` (default
1572864), `maxAspect` (3), `fill` (0.72) and `cellFill` (0.92). `fill` and
`cellFill` describe how much of a layout cell the model fills. Change them
only after you measure new provider output.

### Stale atlases

`ukiyo stale` lists every shipped frame whose current final has another size,
and exits 1 when there is one. It means that `final` ran but `pack` did not:
the game still draws the old frame. Run `ukiyo pack <group>`. `--newer` also
lists finals that are newer than their atlas. That is only a hint, because a
git checkout sets new file times.

## Isometric art

`"view": "isometric"` selects a 2:1 dimetric camera, the same projection as an
isometric `tileset`. Set it in `ukiyo.json` for the whole project, on a kind, or
on a target. A target overrides its kind, and a kind overrides the project.

```json
{ "target": "tea-stall", "compose": "single", "kind": "furniture", "group": "yard",
  "subject": "a wooden tea stall with a paper lantern", "footprint": [2, 1], "facing": "sw" }
```

The grid x axis goes down to the right, and the y axis goes down to the left.
`footprint` is `[w, d]`: `w` cells along x and `d` cells along y, in steps of
0.5. The left visible side of the art is `w` cells long and the right visible
side is `d` cells long.

`iso.tile` in `ukiyo.json` is the width of one cell in board units. The default
is the `width` of kind `tile`, else 1. It must equal the `width` of the
isometric tileset that the game uses.

With a `footprint`:

- `gen` sends a guide image, `<target>/guide.png`: a plain box with the size and
  the angle of the footprint. It does not count against `references.max`.
- `final` makes the art as wide as its footprint, `(w + d) / 2` cells. Set
  `width` for art that is wider than its footprint, such as a roof. Set `height`
  for tall thin art, such as a tree.
- `final` puts the pivot on the centre of the footprint. Set `origin` when the
  pivot in the proof is wrong.
- `final` warns when the lower edges of the art are more than 4° from the grid.
  It cannot measure round art, or art on separate legs or posts. Check those in
  the proof.

Art with no `footprint` keeps the anchor of its kind, so a character stands on
its feet at the bottom centre.

| `facing` | The subject faces | What shows |
|---|---|---|
| `se` | down to the right | front, on the right visible side |
| `sw` | down to the left | front, on the left visible side |
| `ne` | up to the right | back |
| `nw` | up to the left | back |

A `[2, 1]` stall with its counter on the long side faces `sw`.

For a character, draw `se` and `ne`. In the game, mirror `se` for `sw` and `ne`
for `nw`. The atlas frame has `iso.flip`, the direction that the mirrored frame
shows. `flip` is absent when the target draws that direction itself.

The atlas frame has `iso` (`footprint`, `facing`, `flip`), and the atlas has the
width of a cell in px as `meta.iso.tile`. A frame that `drawn` made larger than
the grid has its own cell width as `iso.tile`. See `phaser.md` for the drawing code.

When `iso.tile` or an isometric field of a target changes, run `ukiyo final`.
`pack` stops while a final has the old settings.

A `layer`, `split` or `puppet` on an isometric base uses the pivot of that base.

## Per compose

### sheet

Several assets in one image. One component per asset. Reading order.

```json
{ "target": "cafe-items-1", "compose": "sheet", "kind": "item", "group": "cafe",
  "category": "Cafe ingredients",
  "assets": ["tea leaf", "coffee bean", "milk bottle", "matcha tin"],
  "names": ["tea-leaf", "coffee-bean", "milk", "matcha"] }
```

`names` is optional; defaults to slugified `assets`. Frame names in the atlas
are `<target>/<name>`.

### single

One asset, centred. Frame name in the atlas is `<target>`.

```json
{ "target": "cafe-counter", "compose": "single", "kind": "furniture", "group": "cafe",
  "subject": "a wooden cafe counter with a small till and a cake dome", "height": 2.5 }
```

### strip

One character, N poses in a row. Frames are aligned on the kind anchor so they
do not jitter. Frame names are `<target>/<frame>`.

```json
{ "target": "cafe-guest-fox", "compose": "strip", "kind": "visitor", "group": "cafe",
  "subject": "a small round fox in a knitted scarf",
  "frames": ["idle", "step-a", "step-b", "sit"] }
```

Known frame names get a pose description automatically: `idle`, `step-a`,
`step-b`, `sit`, `happy`, `sleep`, `eat`, `wave`, `talk`. Any other name is used
as the pose text. `poses` (same length as `frames`) overrides.

`character` (`<target>/<asset>`, optional) is the approved character that the
strip shows. The target must come earlier in the manifest. `gen` and `animate`
send it first, with the `character` role, so every frame keeps its body.
`final` then compares the body of each frame with it and warns when the width
for its height differs by more than 20%, or when the size differs by more than
10% from the first frame. In a strip with `facings`, this compares only frames
with the same direction. Arms, legs and hands are not measured. A lying
or curled pose also gives this warning. The warning does not stop `pack`.

An isometric strip can set one direction for each frame with `facings`. It has
the same length as `frames` and replaces `facing`:

```json
{ "target": "fox", "compose": "strip", "kind": "visitor", "group": "yard",
  "subject": "a small round fox", "frames": ["idle-se", "idle-ne"], "facings": ["se", "ne"] }
```

`fps` (default 6) and `loop` (default `true`) set the clip that `pack` writes
to `meta.animations` for the strip.

### effect

One visual effect that gives light or is soft: a flame, sparks, a magic burst,
steam. It is drawn alone on black, with no object that carries it. Frame names
are `<target>/f01` to `<target>/f08`.

```json
{ "target": "lantern-flame", "compose": "effect", "kind": "fx", "group": "shrine",
  "subject": "a small candle flame", "frames": 8, "fps": 12 }
```

| Field | Default | Meaning |
|---|---|---|
| `subject` | | Required. The effect only. |
| `frames` | 8 | Frames of the clip, 4 to 8. |
| `loop` | `true` | `true`: the clip repeats with no jump. `false`: it plays once and ends on nothing. |
| `fps` | 12 | Frames per second. |
| `blend` | `add` | How a game draws it. `add`: as light (flame, sparks, glow). `alpha`: over what is behind it (steam, pale smoke, dust). |
| `anchor` | `bottom` | The point that stays in place in every frame, and the pivot. `bottom`: the base of a flame. `center`: the centre of a burst. |
| `takes` | 2 for a loop, 1 if not | Images of `frames` frames each. |

- An image model does not draw frames that end where they start. `gen` makes a
  second image (`frames/take-2.png`) with the frames that follow those of
  `raw.png`. `cut` makes the loop from all of them: it mixes the frames before
  the first frame of the loop into its last frames.
- With the manual provider, import the first image with no `--asset`, and the
  second with `ukiyo import <file> --target <target> --asset take-2`.
- `cut` counts the frames in each image. When the model drew one or two more
  or fewer than `frames`, `cut` uses the frames that are there and logs the count. It
  fails when all images together have fewer frames than `frames`.
- `cut` reports the loop closure: the largest step between two frames of the
  loop, over the largest step between two frames of the images. It warns
  above 1.25.
- The frames are one clip. `ukiyo review` approves or rejects all of them
  together, and `ukiyo edit` does not take one frame. For new art, run
  `ukiyo gen --force <target>`.
- The background is always black. `cut` takes the alpha of each pixel from its
  brightest channel, so soft edges and glow keep their alpha. `background` and
  `cutout` have no effect.
- Dark smoke does not work: it has no brightness on black. Draw pale smoke, or
  use a `strip`.
- `final` finds one light for each frame of an effect with `blend: "add"`.
  `intensity` is a share of the brightest frame, so the frames in order are how
  the light changes.
- `ukiyo proof` writes a GIF of the clip. A clip that plays once repeats there.

### backdrop

A band that fills the canvas. No cut-out. Resized by width. Its `aspect` is
the declared aspect of the final PNG too. A seamless backdrop is never padded;
`final` warns when it does not match.

```json
{ "target": "cafe-wall", "compose": "backdrop", "kind": "backdrop", "group": "cafe",
  "subject": "warm wood-panel cafe wall with one window and a shelf line",
  "aspect": "3:1", "seamless": true }
```

An isometric backdrop is a room: a floor and two back walls, cut out from the
background. `footprint` is required and is the size of the floor. `aspect` and
`seamless` have no effect. Set `"view": "front"` for a flat picture or a wall
panel in an isometric project.

### iso-wall

The two back walls of a room, made from one approved front-facing panel. No
image is generated. The outputs are `left` and `right`.

```json
{ "target": "wall-panel", "compose": "backdrop", "kind": "wall", "group": "yard",
  "view": "front", "subject": "a wood-panel wall with one window", "aspect": "1:1", "width": 2 },
{ "target": "tea-wall", "compose": "iso-wall", "kind": "wall", "group": "yard",
  "base": "wall-panel/wall-panel", "length": 3, "height": 2, "shade": 0.12 }
```

| Field | Meaning |
|---|---|
| `base` | Required. The panel, an asset of a front-facing `single`, `sheet`, `backdrop` or `texture`. |
| `length` | Required. Length of the wall in cells, in steps of 0.5. |
| `height` | Height of the wall in board units. Default: the kind's `height`. |
| `shade` | How much darker the left wall is, 0 to 0.9. Default 0.12. The light comes from the upper left. |

The edges follow the grid by whole px, so panels in a row join with no gap.
`final` warns when the panel is stretched to fit the wall. When the panel
changes, run `ukiyo final <iso-wall>` and review the walls again. `pack` stops
while the walls do not match the panel that ships.

### texture

One material that repeats in both directions, such as grass, sand or a wall.
The model draws the material, and `final` makes the opposite edges match.

```json
{ "target": "grass", "compose": "texture", "kind": "tile", "group": "ground",
  "subject": "short soft grass, with small tufts in close greens" }
```

| Field | Meaning |
|---|---|
| `subject` | Required. The material only. A large stone or a flower shows again in every repeat. |
| `surface` | `ground` (default) is seen from above. `wall` is seen from the front. |
| `flatten` | How much of the slow light changes `final` removes, 0 to 1. Default 0.7. Use 0 to keep them, and for a material with a large part in another colour, such as a post in a plaster wall. Above 0 such a part gets a light halo. |
| `repair` | `true`: `gen` makes one more edit that redraws the joins. Default `false`. Use it for a regular pattern, such as bricks. |
| `animate` | A surface that moves: water, lava, fog, a waterfall. See "Animated textures" below. |

- `width` (or the kind's) is the size of one repeat, in board units. The final
  is square. Change a texture with `ukiyo edit`, like a `single`.
- `final` lays the opposite edges over each other and cuts along the path where
  they differ least. The cut follows drawn lines, such as the joints between
  stones, so it does not go through a flat shape. For a regular pattern it
  chooses the overlap at which the pattern continues.
- `final` checks the join and fails the texture when the join shows. A failed
  check is in `meta.json` as `checks`. It stops `ukiyo approve` and `ukiyo pack`
  for the texture until a new `final` passes.

  | Check | Fails when | Fix |
  |---|---|---|
  | `texture-join` | The join score is over 2: the two ends do not match. About 1 is the texture's own variation. | Set `repair`, or generate it again. A material with bands does not repeat: use a `backdrop` for a wall panel. |
  | `texture-join` | The step is over 3: the cut goes through shapes. A good join is under 2. | Generate it again, or set `repair`. |
  | `texture-repair` | The drift is over 0.35: the repair edit moved the pattern, so a faded second copy shows. | Remove `repair` when the join is good without it, or run `ukiyo gen --force`. |
- With the manual provider, `ukiyo gen` writes `repair-input.png`. Bring in the
  edit of it with `ukiyo import <file> --target <target> --asset repair`.

#### Animated textures

`animate` makes a loop from the texture. No frame is generated. `pack` moves
the pixels of the approved texture with noise that repeats, so each frame
repeats on x and y, and the frame after the last one is the first one.

```json
{ "target": "pond", "compose": "texture", "kind": "tile", "group": "ground",
  "subject": "calm pond water, soft pale ripples",
  "animate": { "frames": 4, "periodMs": 1200, "ripple": 0.02, "shimmer": 0.15 } }
```

| Field | Default | Meaning |
|---|---|---|
| `frames` | 4 | Frames of the loop, 2 to 16. 3 or 4 read as water. |
| `periodMs` | 1200 | Length of the loop. |
| `flow` | `[0, 0]` | Tiles the picture moves during the loop, on x and y. Whole numbers. `[0, 1]` on a `wall` texture is a waterfall. |
| `ripple` | 0.02 | How far the ripples move a pixel, as a share of the tile. 0 to 0.2. |
| `shimmer` | 0 | How much the ripples change the brightness, 0 to 1. |
| `cells` | 3 | Ripples across one tile. |
| `caustics` | `false` | `true`: `pack` also writes `<target>-caustics.png`, the light lines of shallow water. |

`pack` writes these files for the target:

- `<target>.png`: the texture, one tile, as for a texture with no `animate`.
- `<target>-anim.png`: the frames in one row.
- `<target>-noise.png`: the noise, 128 px. `R` moves a pixel on x and `G` on
  y, and 128 is no move. Use it in a shader in place of the frames.
- `<target>.json`: `meta.texture.animation` is `{ image, frames, frameWidth,
  frameHeight, durationMs }`. `durationMs` is the time of one frame.
  `meta.texture.noise` is `{ image, size }`.
- `<target>-caustics.png`, with `caustics`: white lines with alpha, at most
  512 px. It repeats. `meta.texture.caustics` is `{ image, size }`.

`ukiyo proof` writes a GIF of the loop on 3 x 3 tiles.

### tileset

16 tiles that join two textures, or one texture and empty space. A tile is
chosen from its four corners. Each corner has the upper or the lower material,
so 16 tiles cover every case.

```json
{ "target": "grass-path", "compose": "tileset", "kind": "tile", "group": "ground",
  "upper": "grass/grass", "lower": "sand/sand",
  "edge": "short grass tufts that hang a little over the path" },
{ "target": "cliff", "compose": "tileset", "kind": "tile", "group": "ground",
  "view": "side", "upper": "soil/soil", "background": "#FF00FF",
  "edge": "a thick layer of grass on every top surface" },
{ "target": "terrace", "compose": "tileset", "kind": "tile", "group": "ground",
  "view": "front", "upper": "grass/grass", "face": "soil/soil", "lower": "sand/sand",
  "height": 0.4, "edge": "a lip of grass that hangs over the front face" },
{ "target": "grass-path-iso", "compose": "tileset", "kind": "tile", "group": "ground",
  "view": "isometric", "source": "grass-path", "side": "soil/soil", "width": 2 }
```

| Field | Meaning |
|---|---|
| `view` | `top-down` (default), `front`, `side` or `isometric`. Use `front` for a game that looks at the front of things from a little above. |
| `upper` | The texture on the set corners. Required, except for `isometric`. On a `front` view, the top of the raised area. |
| `lower` | The texture on the other corners. Required for `top-down` and `front`. Not allowed for `side`, where they are transparent. |
| `overlay` | `top-down` only. `true`: the tiles have only the `upper` material and their other corners are transparent. Draw them over another layer, such as a shore over a `texture` with `animate`. Not allowed with `lower` or `edge`. |
| `face` | `front` only, required. The texture of the front face, below the raised area. Give that texture `"surface": "wall"`. |
| `height` | `front` only. How tall the face is, in tiles: 0.2 to 6, default 0.4. |
| `edge` | What the model draws where the two meet. One edit for the whole set. Without it, nothing is generated and the materials meet at a plain border. |
| `shape` | `round` (default) or `square` corners. |
| `source` | `isometric` only, required. The top-down tileset to project. No image is generated. |
| `side` | `isometric` only. A texture for the sides of one more tile, `block`: the upper material raised by `depth`. |
| `depth` | The height of `block` in board units. Default 0.5. |

- The textures come first in the manifest, and are approved first. A texture
  and its tileset have the same `width`.
- The outputs are `00` to `15`, named by corner mask: top-left 1, top-right 2,
  bottom-left 4, bottom-right 8. `15` is all upper, `00` is all lower.
- The model edits one map that holds all 16 tiles. `final` keeps the edit near
  the borders only, and gives every tile the same px on edges of the same kind.
  Any two tiles whose corners agree therefore fit.
- The edit has about 300 px for each tile. `final` warns when larger tiles get
  soft borders.
- On a `side` view, set `background` to a colour that is in neither the texture
  nor the edge. The edit is cut from it. There are no slope tiles.
- On a `front` view, the 16 tiles hold the top and the first half tile of the
  face. A face taller than 0.5 also gets face tiles: `face-1-left`,
  `face-1-middle`, `face-1-right`, then `face-2-left` and so on. They are drawn
  from the `face` texture, without the edit. Keep `height` + 1 empty cells below
  a raised area.
- The `width` of an isometric tile is the width of its diamond, which is 2:1. A
  square tile of 1 unit has about the same detail at 1.4 units.
- When a texture changes, run `final` on the tileset and review it again. Run
  `gen --force` as well when the edge no longer fits.
- The tiles are reviewed together. Neither `approve` nor `redo` takes one tile.

#### Tile files

`pack` writes textures and tilesets to their own files in `atlas.dir`, and not
into the atlas of their group. A target cannot have the name of an atlas group.

| File | Content |
|---|---|
| `<target>.png` | A texture: the bare image. A tileset: 4 columns, with 2 px of each tile's edge repeated around it (`margin` 2, `spacing` 4). |
| `<target>.json` | The frames, in the format of an atlas. For a tileset, `meta.tileset` has the tile size, `margin`, `spacing`, the `view`, and `frames`: the frame of each corner mask. A `front` view also has `height` and `faces`: the `left`, `middle` and `right` frame of each row. |
| `<target>.tsj` | Tilesets only. A Tiled tileset with a corner terrain set. |

- With `atlas.shipScale`, the shipped tile must be a whole number of px, and an
  isometric one a multiple of 4 px wide. `pack` stops when it is not.
- `pack` stops when the new files would lose frames that the current ones have,
  for example after a lower `height`. Pass `--allow-drop` to remove them.
- `atlas.quantize`, `atlas.pot` and `atlas.format` do not apply to these files.

### layer

Overlays for one shared base: outfits, hats, faces, patterns. Each layer is an
edit of the base shown in a flat marker colour (`baseTint`). ukiyo registers
the edit to the base (scale and translation), keeps the pixels that are new,
and writes the overlay at the base's scale. Its pivot is the base's anchor
point, so the pivot can be outside 0..1. Draw base and overlay at the same
position.

```json
{ "target": "crt-outfits-1", "compose": "layer", "kind": "visitor", "group": "critters",
  "base": "crt-body/body-front", "subject": "a round blob critter body, front view",
  "tint": "fabric", "order": 2,
  "layers": [ { "id": "apron-front", "label": "a simple apron" },
              { "id": "apron-back", "label": "the apron's back ties", "base": "crt-body/body-back" } ] }
```

- The base target must come earlier in the manifest and be finalised first.
- One layer target is one slot family. The Combinations tab picks at most one
  asset per layer target, so put hats and outfits in separate targets.
- `order` sets the draw order in the Combinations tab. The base is 0. Use a negative order for layers drawn behind it (ears, tails).
- `diffThreshold` (default 64) is the colour distance at which a pixel inside
  the base counts as new. Raise it when base-coloured noise stays in the overlay.
- `meta.json` records `registration` per layer: `iou` (fit, 0..1), `scale`,
  `coverage` (share of the base the overlay covers). `final` warns below 0.8.
- Rejected layer: `ukiyo redo <target> <id>`, then `ukiyo gen <target>` redraws
  only the missing layers. Manual path: `ukiyo import <file> --target <t> --asset <id>`.

### split

Pieces of an approved asset, cut by mask so they keep its pixels, for props
whose pieces move on their own. Every coordinate is in px of the base's
final PNG, from its top-left.

```json
{ "target": "prop-bell-rope", "compose": "split", "kind": "furniture", "group": "props", "aspect": "1:1",
  "base": "shrine-feat-tall/bell-rope", "subject": "a golden bell with a rope under a wooden frame",
  "pieces": [
    { "id": "bell", "poly": [[244, 28], [268, 28], [268, 41], [300, 41], [300, 121], [212, 121], [212, 41], [244, 41]],
      "colors": ["#fcc83a", "#e39213"], "tolerance": 40, "seeds": [[256, 70]], "joint": [256, 34] },
    { "id": "rope", "box": [226, 116, 288, 256], "seeds": [[256, 160]], "joint": [256, 118], "parent": "bell" } ] }
```

- `base`: an asset of an earlier target, finalised first.
- A piece selects the pixels inside `box` and `poly` (both when both are
  set), near one of `colors` and not near one of `except` (within
  `tolerance`), in the connected regions that hold `seeds`. `fillHoles`
  (default true) adds pixels the selection encloses. A pixel belongs to the
  first piece that selects it.
- `joint`: the point the piece turns about.
- `cap`: joint cap radius in base px. The parent (or the plate, for a piece
  with no parent) keeps the piece's pixels within this distance of the
  joint. A disc turns onto itself, so a shoulder or elbow stays closed when
  the piece turns. Set it to about half the limb's width, and put the joint
  at the centre of the round end.
- `mode`: what the plate keeps under the piece.
  - `detach` (default): nothing, except `seam` px (default 2) along each cut
    where the piece touches art that stays. For a piece with only air behind it.
  - `cover`: the piece itself. For a piece that only glows, stretches over
    its own place or turns about its centre.
  - `fill`: the `plate` edit. Set `plate` to what to remove ("the paper
    strips"); ukiyo asks for an edit of the base without it, registers the
    edit and blends it in under the piece.
- `add`: `[{ "id", "label", "rest" }]`. A new thing drawn onto the base in the
  marker colour `baseTint`, kept by difference (`diffThreshold`) like a
  `layer`. Cut pieces from it with `"from": "<id>"`. `rest: false` drops what
  is left after its pieces are cut (edge noise from the edit).
- `z`: draw order (plate 0, pieces from 1 in list order). `parent`: another
  piece this one hangs from.
- Outputs: `plate` (when a piece leaves the base), each add with `rest`, then
  each piece. Each is cropped to its art and padded to the target's
  `aspect` about its centre. `meta.json` and the atlas frame record `part`
  (see "Multipart props" in `phaser.md`).
- `final` always rebuilds a split (it is quick), writes the registered edits
  to `registered/<id>.png` for checking, warns when the outputs do not rebuild
  the base, and sets an output whose pixels changed back to pending.

#### Multipart rules (`ukiyo plan`)

`ukiyo plan` writes `split` targets by rule. The rules live in `ukiyo.json`:

```json
"rig": {
  "prefix": "prop-", "group": "props", "aspect": "1:1", "stagger": 100,
  "groups": ["features"],
  "score": { "regions": [15, 45, 0.3], "protrusion": [0.02, 0.3, 0.4], "edges": [0.15, 0.45, 0.15], "components": [1, 4, 0.15] },
  "kinds": { "furniture": { "threshold": 0.3, "maxParts": 8 } },
  "materials": {
    "hanging": { "describe": "a thing that hangs from a hook or a cord: a lantern, a bell",
                 "pivot": "contact-top", "lag": 120,
                 "rest": { "kind": "swing", "amount": [0.8, 1.3], "periodMs": [3000, 4200] },
                 "use":  { "kind": "swing", "amount": [2.5, 4.5], "periodMs": [600, 900], "durationMs": [1600, 2400] } },
    "flame":   { "describe": "a candle flame", "pivot": "bottom", "mode": "cover",
                 "rest": { "kind": "flicker", "amount": [0.1, 0.14], "periodMs": [2400, 2800] } } } }
```

- `score`: each term is `[low, high, weight]`; the score is the weighted mean
  of each measure mapped from `low..high` to `0..1`.
- `kinds.<kind>.threshold`: sprites at or above it get a plan.
  `maxParts`: the most pieces a plan keeps (largest first).
- `materials.<name>`: `describe` is what the model looks for. `rest`, `use`
  and `gust` are motion bands (the game picks a value in each band per
  piece). `kind` is the project's own motion name; ukiyo copies it into the
  atlas. `pivot`: `contact-top`, `contact-bottom` or `contact` (where the
  piece touches the rest), or `top`, `bottom`, `center` of its own box.
  `contact-top` is the hook: the topmost point where the piece touches what
  it hangs from (the plate or its parent), near its vertical axis, not a
  neighbour at its side. Use it for everything that hangs.
  `mode` forces what the plate keeps; without it a piece that mostly touches
  air is `detach` and any other is `fill`. `lag`: ms per level of a chain.
  `phases`: copied to the game.
- `stagger`: ms between siblings of one material.
- `groups`: only plan assets of these atlas groups. `group`, `aspect`,
  `prefix`: for the split targets it writes.

How the plan cuts a piece:

- A `contact-top` piece (it hangs) may extend 20% past the model's box, and
  stops at colour boundaries. Its mask never takes the carrier (a rope, beam
  or post that runs through the box) or another labelled piece's body, and
  keeps its own cap, rim and cord. When `box` and `except` alone would select
  more, the plan writes the mask's outline as `poly`.
- `except` holds only colours of the carrier and of the other pieces that
  the piece does not have. A colour in the piece's own area is never
  excluded: for a hanging piece its body, cap, rim, cord and the art in its
  box nearer its seed than any other seed; for any other piece the art round
  its seed.
- Pieces with `locked: true` are cut first and the plan cuts round them.

Check a plan against the approved hand plans before you replace them:
`ukiyo plan <targets> --dry --ignore-locks --json`.

On a split target, pieces take `material` and an optional `motion`
override (`{ "rest": {...}, "use": {...}, "gust": {...} }`), and `locked:
true` keeps a piece through `ukiyo plan`. `plan` records `source` (`auto`
or `hand`), `score` and `locked` (keep the whole target). The plan's review
status is in the target's `meta.json` (`plan.status`).

#### Lights

Light points come from the art: one light per lit region, never placed by
hand. A game draws one glow per point.

```json
"rig": {
  "materials": {
    "lantern": { "describe": "a paper lantern that hangs and glows at night", "pivot": "contact-top", "emits": "body", "rest": { "kind": "swing", "amount": [0.8, 1.3] } },
    "light":   { "describe": "a lit window or paper panel", "pivot": "center", "mode": "cover", "emits": "lit" }
  },
  "lights": { "match": "lantern|toro|andon|candle", "lit": { "minValue": 0.9, "hue": [35, 75], "minSat": 0.25, "core": { "maxSat": 0.35, "minValue": 0.95 } },
              "body": { "minValue": 0.72 }, "open": 1, "minArea": 8, "minThick": 4, "minShare": 0.15 }
}
```

- `emits: "lit"`: one light per region drawn lit in the piece: bright
  (`lit.minValue`) and warm (`lit.hue`, `lit.minSat`), or pale and very
  bright (`lit.core`, a flame's core). Regions under `minArea` px, thinner
  than `minThick` px or under `minShare` of the largest in the piece are
  dropped, after the mask is opened by `open` px.
- `emits: "body"`: one light at the bright body of the piece (value at least
  `body.minValue`), for a paper lantern drawn unlit by day.
- `lights.match`: assets of the `rig.groups` atlases whose name or subject
  matches are light sources. One with no emitting split piece is searched as
  a whole for `lit` regions.
- Output: `ukiyo final` writes `lights` to `meta.json`; `ukiyo pack` writes
  them into each frame: `{ "x", "y", "radius", "color", "intensity",
  "piece" }`, `x` and `y` as shares of the content box, `radius` as a share
  of its width. A base frame carries the lights of its pieces cut from its
  own pixels, tagged with `piece`; lights on an `add` are on the piece only.
- Override, on any target, keyed by output (asset name or piece id), in px
  of the final PNG (for a split, of the base's final PNG, like joints):

  ```json
  "lights": { "window": { "locked": true, "points": [{ "x": 256, "y": 122, "radius": 18 }] } }
  ```

  A locked entry replaces what is found. `points: []` says the output gives
  no light.
- Review: `ukiyo proof` draws the points, numbered, on the part plan. An
  asset with lights and no split has its own number. When that number is
  rejected, the asset packs no lights.

#### Wind and light review

Every sprite the rig rules cover gets a wind and light review. `ukiyo plan`
runs the pass on every asset of the `rig.groups` atlases, planned or not,
and `ukiyo plan --score` runs it without asking the model for labels.

```json
"rig": {
  "wind": { "materials": ["paper", "chime", "streamer", "hanging", "lantern", "stem", "canopy", "blade", "awning"] }
}
```

- `wind.materials`: the materials the wind moves. Stone, wood, metal,
  flames, water and lit panels are not in the list.
- The pass writes `effects` on the asset in `meta.json`:

  ```json
  "effects": { "wind": ["canopy", "paper"], "light": "none", "lights": 0, "lit": 7,
               "why": "split pieces of canopy, paper; ...", "hash": "…",
               "source": "plan", "status": "pending" }
  ```

  - `wind`: the wind materials of the pieces of its split. A sprite with no
    split takes the material of a trigger that matches its name (check it:
    "bell" also matches "belly"). `none` when nothing moves.
  - `light`: `art` for a light source (`lights.match`, or an emitting
    piece), with `lights` points found by `final`. `lit` counts regions that
    look lit to the detector, whatever the name. A warm palette gives many;
    the reviewer checks them for a lamp the rules missed.
  - `hash`: the final PNG when the pass ran. A regenerated sprite gets a new
    proposal. A review set by hand (`source: "hand"`) or approved is kept
    while the art is the same.
- Review: `ukiyo proof --only wind` gives each sprite a number. To change a
  proposal, run `ukiyo approve <target> <asset> --wind paper,stem --light none`.
  A changed entry gets `source: "hand"`, and later passes keep it while the art
  is the same.
- A game guard can require the review (the Hidamari Shrine project runs
  `tools/check-wind.mjs`).

### parts

A separated character-parts sheet for a skeletal rig. ukiyo does not rig. It
cuts the parts and scales them consistently.

```json
{ "target": "rig-fox", "compose": "parts", "kind": "visitor", "group": "cafe",
  "subject": "a small round orange fox in a knitted scarf", "rigType": "mascot",
  "reference": "cafe-guest-mika/idle",
  "parts": [ { "label": "head with face" }, { "label": "left ear" }, { "label": "right ear" },
             { "label": "body" }, { "label": "left arm" }, { "label": "right arm" },
             { "label": "left foot" }, { "label": "right foot" }, { "label": "tail", "required": false } ],
  "proportions": { "body": 0.92 }, "uniformFrom": "body", "height": 1.0 }
```

- `reference` (`<target>/<asset>`, a cut asset) makes the sheet an **edit** of
  the assembled character, so every part matches it.
- `uniformFrom` + `proportions`: one scale factor for all parts, chosen so the
  named part reaches its proportion of the kind height. Outline weight stays
  even. Another part listed in `proportions` gets its own height instead; set
  `stroke` so its outline stays even. Without `uniformFrom`, each listed
  proportion is applied per part.
- `names` overrides the output names in reading order.
- The prompt tells the model: head without ears, clothes on the body, small
  limbs with cut ends, true relative sizes, strict grid order.
- `rig` assembles the parts into a skeleton. `root` is the part every other
  part hangs from (the body). It is written as the plate; `pivot` is where it
  squashes and turns (default: its bottom centre). Each entry of `bones` gives
  `joint` (the pivot in the part's final px), `at` (where that joint sits in
  its parent's final px), `parent` (default: the root), `z` (draw order, the
  root is 0, negative draws behind it), `material`, and optional `mirror`
  (flip the part left to right) and `planted` (not attached to the root: feet
  stay on the ground when the body moves). `final` writes `part` like a
  split, so `pack` and the game read both the same way.
- `rig.animations` holds keyframed clips (`idle`, `attack`, ...). Each key
  gives a part's pose at `t` ms: `a` degrees about its joint, `dx`/`dy` px,
  `sx`/`sy` scale about its joint. Missing channels are the rest pose; keys
  ease in and out. The clips are written to the root part's
  `part.animations`.
- Rigs work best with few joints: a round body with floating hands and feet,
  and each held item as its own part attached to its hand. With a `rig`, the
  prompt asks for whole parts in the character's own view and colours.

  ```json
  "rig": { "root": "body", "bones": {
    "front-hand": { "joint": [29, 31], "at": [235, 204], "z": 3 },
    "weapon":     { "joint": [76, 108], "at": [29, 31], "parent": "front-hand", "z": 2 },
    "front-foot": { "joint": [34, 45], "at": [154, 258], "z": -1, "planted": true } },
    "animations": { "idle": { "durationMs": 1600, "keys": {
      "body": [{ "t": 0 }, { "t": 800, "sx": 1.03, "sy": 0.96 }, { "t": 1600 }] } } } }
  ```

### puppet

A character whose limbs move, made from its approved art. Use it for a new
character rig. Use `parts` for held items, hats and other separate items.

```json
{ "target": "puppet-elf", "compose": "puppet", "kind": "character", "group": "rpg",
  "base": "hero-elf/hero-elf", "subject": "a round elf ranger in a green hood",
  "limbs": ["left-arm", "right-arm", "left-foot", "right-foot"],
  "animations": { "idle": "breathe", "wave": "wave" } }
```

`gen` makes one edit. It removes every limb from the approved character and
fills the area behind them. `final` then compares the two images. The removed
areas are the limbs, and they keep the approved pixels. The outputs are `body`
and one asset per limb, with the same `part` data as a `parts` rig.

An entry of `limbs` is an id, or an object with the fields below. The id shows
where the limb is:

- Start with `left-` or `right-` for a limb at one side. These are the sides of
  the image, not of the character.
- Use one of these words for the kind: `arm`, `hand`, `paw`, `leg`, `foot`,
  `boot`, `tail`, `wing`, `fin`, `gills`, `ear`, `horn`, `hair`. Presets move a
  limb by its kind.
- One limb can have several separate areas, for example three gills.

| Field | Default | Meaning |
|---|---|---|
| `base` | required | The approved character, `<target>/<asset>`. It must come earlier in the manifest. |
| `subject` | required | Short description of the character. |
| `limbs[].id` | required | Asset name. `body` is reserved. |
| `limbs[].label` | from the id | What the edit removes, for example "the front arm with its hand". |
| `limbs[].z` | automatic | Draw order. The body is 0. The default is behind the body, or in front when most of the limb lies over the body. |
| `limbs[].cut` | none | Box `[x, y, width, height]` around the limb, as fractions (0 to 1) of the base's final PNG. Set it when the id does not find the limb. |
| `limbs[].draw` | `false` | Draw the limb in an edit of its own. Use it for a limb that another part hides, or that lies over a body of the same colour. |
| `limbs[].mirror` | none | The id of a limb with `draw`. This limb is a copy of it, flipped left to right, and uses no image. Use it for a character seen from the front. Set `joint` on both limbs. |
| `limbs[].floating` | automatic | The limb does not touch the body, for example a floating hand. |
| `limbs[].parent` | the body | The limb that this limb is attached to. |
| `limbs[].planted` | `false` | The limb does not move with the body, for example a foot on the ground. |
| `limbs[].joint` | automatic | Joint position as fractions (0 to 1) of the base's final PNG. |
| `limbs[].material`, `limbs[].motion` | none | Same as a `split` piece. |
| `pivot` | bottom centre | Where the body turns and squashes, as fractions (0 to 1) of the base's final PNG. |
| `bend` | none | One end of the body that bends. See "Bending tail". |
| `faces` | none | Other art for a limb. See "Faces". |
| `turn` | none | The turn between a side view and this view. See "Turn". |
| `marker` | automatic | For `draw` limbs: the colour the body is shown in, `#RRGGBB`. The default is the colour farthest from the character's colours. |
| `diffThreshold` | `64` | For `draw` limbs: colour distance from the marker above which a pixel belongs to the limb. |
| `animations` | `{ "idle": "breathe" }` | Clips by name. A value is a preset, or keys in the format of `rig.animations`. Use `body` for the body. |

| Preset | Plays | Motion |
|---|---|---|
| `breathe` | loop | The body stretches a little and the limbs sway. |
| `swim` | loop | The legs kick, the arms paddle and the tail sways. |
| `walk` | loop | Legs and arms swing in turn and the body bobs. |
| `wave` | once | One arm waves. The right arm is used if there is one. |
| `hop` | once | The body squashes and jumps, and the limbs spread. |
| `flip` | once | One backward somersault of a character that faces right. Limbs and tail drag behind. Set `pivot` to the middle of the body. |

#### Faces

`faces` gives a limb other art in the same place, for example closed eyes:

```json
"faces": [{ "id": "blink", "label": "both eyes closed, each one a short curved line" }]
```

- Each face is one edit of the approved character, so it uses one image.
- `limb` is the limb that shows it. The default is `head`.
- Only the pixels that the edit changed are used. The rest is the limb's own art.
- A clip shows a face with `"faces": { "head": [{ "t": 100, "id": "blink" }, { "t": 220, "id": null }] }`. `null` shows the limb's own art.

#### Turn

`turn` connects a front view and a side view of one character. Make one puppet
for each view, and set `turn` on the front view:

```json
"turn": { "side": "cat-side-puppet", "face": "blink", "durationMs": 960 }
```

| Field | Default | Meaning |
|---|---|---|
| `turn.side` | required | The puppet target of the side view. It must come first in the manifest. |
| `turn.face` | none | The face that both views show when they change. Both puppets must have it. |
| `turn.durationMs` | `960` | Length of the turn. |

- Both puppets need a limb with `head` in its id.
- Set `height` on the two approved characters so that the heads have the same width.
- Set `pivot` of the side view to the middle of its body.
- The mirrored side view has its colour patches on the other side.
- Run `ukiyo final` on the front view again after the side view changes.
- Check the `turn` clip in `motion.gif` of the front view.

#### Bending tail

Use `bend` for a long tail that is one shape with the body, such as a fish
tail. The tail stays in the `body` image, so it has no joint and no seam.

```json
"pivot": [0.56, 0.55],
"bend": { "id": "tail", "from": [0.48, 0.64], "to": [0.03, 0.59], "lagMs": 220 }
```

| Field | Default | Meaning |
|---|---|---|
| `bend.from` | required | Where the bend starts, as fractions (0 to 1) of the base's final PNG. |
| `bend.to` | required | The tip of the tail, in the same fractions. |
| `bend.id` | `tail` | Name of the tail in `animations`. It is not an output. In a key, `a` is the turn at the tip in degrees. The other channels have no effect. |
| `bend.lagMs` | `220` | How much later the tip moves than the start. |

- Every preset moves the tail when `bend` is set.
- Do not list the same tail in `limbs`.
- Limbs do not follow the bend. Attach them before `from`.

- Generate the base with the limbs held away from the body and from each other.
  Two limbs that touch are one area, so each needs a `cut` box.
- A limb behind the body gets a round root under the body, and its joint is at
  the centre of that root.
- `pack` stops when a puppet frame was made from another base, or placed on
  another body, than the one that ships. Review all outputs of a puppet together.
- A puppet uses the scale of its base, so `drawn` is not allowed.
- A puppet uses one image for the body and one for each `draw` limb. `gen`
  skips the images that exist.
- If you redo the body, also redo each `draw` limb, because it was drawn on the
  old body. `ukiyo gen --force <target>` does both.
- `registered/joints.png` shows the approved character, the rest pose, and the
  limbs turned 25 degrees each way (a `bend` at 60). `ukiyo proof` shows it too. Check it for
  gaps before you approve.
- `motion.gif` plays the clips. See "Motion preview".

## Effects

What `pack` writes for light, water, particles and weather. ukiyo bakes the
art and writes the rest as data. A game applies the data at run time. See
[phaser.md](phaser.md#effects) for the code.

### Clips

`meta.animations` in the atlas JSON has one clip for each `strip` and `effect`,
with the frames that ship: `{ "frames": [...], "fps", "loop", "blend" }`. `blend`
is on effects only.

### Lights

See "Lights" under `split` for how light points are found. These settings add
to it:

```json
"rig": {
  "materials": {
    "flame": { "describe": "a candle flame", "pivot": "bottom", "emits": "lit",
               "flicker": { "kind": "flicker", "amount": 0.2, "periodMs": 900 }, "emitter": "embers" }
  },
  "lights": { "match": "lantern|neon", "lit": { "hue": [[35, 75], [170, 200]] },
              "flicker": { "kind": "pulse", "amount": 0.1, "periodMs": 2400 } }
}
```

- `lit.hue` is one band or a list of bands, in degrees. The default finds warm
  light only. Add a band for moonlight, neon or magic. A band whose start is
  over its end goes through 0: `[330, 20]` is red.
- `flicker` on a material: how the lights of its pieces change with time.
  `kind` is `steady`, `flicker` (at random, as a flame) or `pulse` (an even
  rise and fall). `amount` is the largest change as a share of the strength.
  `periodMs` is the time after which the change repeats.
- `emitter` on a material: a target with `particles` that the light gives off
  from its top.
- `rig.lights.flicker` and `rig.lights.emitter` are for lights that no split
  piece carries.
- `pack` writes `flicker` and `emitter` on each light point of a frame.

### Water regions

```json
"rig": { "water": { "match": "pond|river|lake|sea", "hue": [165, 250], "minSat": 0.18, "minValue": 0.25, "minShare": 0.01 } }
```

`final` searches each asset whose name or subject matches `match` for regions
in the hue band. `pack` writes them to the frame as `water`: a list of
`{ x, y, w, h, fill }`. The box is in shares of the content box. `fill` is the
share of the box that is water. Use them for shimmer and for the reflection of
what stands over the water.

### Wind

When the wind review of an asset is approved, `pack` writes `wind` to its
frame: the materials that the wind moves. `ukiyo plan` runs that review for
backdrops and strips too, when it finds wind or light on them.

### Maps

```json
{ "target": "stone-lantern", "compose": "single", "kind": "prop", "group": "shrine",
  "subject": "a stone lantern with a lit window", "maps": ["normal", "emissive", "shadow"] }
```

`pack` makes the maps from the frames that ship.

- `normal`: `<group>_n.png`. The shape rises from its edge, and the brightness
  of the art adds a little relief. `R` is x and `G` is y, with y up. A frame
  with no `normal` map faces the viewer there.
- `emissive`: `<group>_e.png`. The lit pixels of the art (the `lit` rule of
  `rig.lights`) in their own colour, and nothing else. For an `effect` with
  `blend: "add"`, every pixel.
- Both sheets have the size of the atlas and the same frames.
  `meta.maps` names them.
- `shadow`: the frame gets `shadow`, an ellipse on the ground under the art:
  `{ x, y, rx, ry }`. `x` and `rx` are shares of the width of the content box,
  `y` and `ry` of its height.

A piece of a `split`, a limb of a `puppet` and an overlay of a `layer` get
the `normal` and `emissive` maps of their base target. `shadow` is not
allowed on `split`, `puppet`, `layer` and `parts` targets. `maps` is not
allowed on `texture`, `tileset` and `iso-wall` targets.

A normal map made from flat painted art is an estimate. Look at it under a
moving light before you ship it.

### Particles

The art of a target can be particles. `pack` writes an emitter with the name
of the target to `meta.emitters`.

```json
{ "target": "petals", "compose": "sheet", "kind": "fx", "group": "shrine",
  "assets": ["a pink cherry petal", "a pale cherry petal"],
  "particles": { "preset": "petals", "rate": 8 } }
```

Presets: `rain`, `snow`, `petals`, `leaves`, `fireflies`, `embers`, `sparks`,
`dust`, `bubbles`, `smoke`. A preset gives every value. A value in `particles`
replaces the value of the preset.

| Field | Meaning |
|---|---|
| `zone` | Where particles start. `top`: along the top edge of the view. `area`: anywhere in the view. `point`: at the emitter. |
| `rate` | Particles a second. For `top` and `area`, at a view 400 CSS px wide. |
| `burst` | That many particles start at once, and `rate` is not used. `0` turns off the burst of a preset. |
| `lifespanMs` | `[least, most]`. |
| `speed` | `[least, most]`, CSS px a second. |
| `angle`, `spread` | Direction in degrees (0 is right, 90 is down), and how far a particle may differ from it. |
| `gravity` | `[x, y]`, CSS px a second each second. Up is negative `y`. |
| `scale` | `[start, end]`, as a share of `size`. |
| `alpha` | Opacity over the life of a particle, at equal steps. `[0, 1, 0]` fades in and out. |
| `rotate` | `[least, most]`, degrees a second. |
| `sway` | `{ amount, periodMs }`: a side to side move. |
| `blend` | `add` or `alpha`. |
| `size` | The longest side of a particle in CSS px at scale 1. |

The emitter has `frames` (a particle takes one at random), or `clip` for a
`strip` or an `effect` (each particle plays that clip of `meta.animations`).
`ukiyo proof` writes a GIF of the emitter.

### Scene

```json
"scene": {
  "phases": { "day": {}, "dusk": { "tint": "#ffb38a", "ambient": 0.8, "lights": 0.5 }, "night": { "tint": "#5a6aa8", "ambient": 0.45, "lights": 1 } },
  "weather": { "rain": { "emitters": ["rain"], "tint": "#b8c4d8", "ambient": 0.85, "wind": 1.6, "flash": { "everyMs": 9000 } } }
}
```

`scene` in `ukiyo.json` is the light and weather of the game. `pack` writes it
to `scene.json` in the atlas folder.

- `phases`: times of day. `tint` multiplies the colours of the scene.
  `ambient` is the light that reaches everything. `lights` is the strength of
  the light points of the art: 0 by day, 1 at night.
- `weather`: `emitters` are targets with `particles`. `tint` and `ambient`
  multiply those of the phase. `wind` is the strength of the wind on multipart
  props. `flash` is lightning: the mean time between two flashes.

## Motion preview

`ukiyo final` writes `<target>/motion.gif` for each puppet, rigged `parts`
target and `split`. It plays every clip in turn, with the clip name below. Art
with no clips plays the rest motion of its materials. Art with no motion gets
no GIF.

- The GIF is for confirmation only. `pack` does not read it.
- `final` renders it again only when the art or its placement changed.
- `ukiyo motion [targets...]` always renders it again.
- The GIF of a front view with a `turn` needs the side view's finals.

`ukiyo proof --packed [targets...]` also renders the GIF from the shipped frames
of the atlas, to check the packed art.

## Kinds (in `ukiyo.json`)

```json
"kinds": {
  "backdrop":  { "width": 8,    "anchor": "top-left",      "aspect": "1:1" },
  "furniture": { "height": 2,   "anchor": "bottom-center", "aspect": "2:1" },
  "visitor":   { "height": 1.5, "anchor": "bottom-center", "aspect": "1:1" },
  "item":      { "height": 0.75, "anchor": "center",       "aspect": "1:1" },
  "icon":      { "height": 0.5, "anchor": "center",        "aspect": "1:1" },
  "tile":      { "width": 1,    "anchor": "top-left" }
}
```

The `aspect` values above are an example. Each project picks its own. `aspect`
does not apply to textures and tilesets. A project that sets `kinds` replaces
the default list, so add `tile` to it. A kind can set `view` (`front` or
`isometric`).

### Aspect ratio

`aspect` (optional, `"width:height"`) fixes the shape of every final PNG of
the kind. A target's `aspect` overrides it. Without one, the final keeps its
trimmed size. With one:

- `final` pads the PNG with transparent pixels to the ratio. It never
  stretches or crops. The padding follows the kind's `anchor`:
  `bottom-center` splits extra width evenly and puts extra height on top, so
  the ground contact stays at the bottom centre; `center` splits both evenly;
  `top-left` pads on the right and at the bottom. An even split is rounded up
  to an even number of pixels. A size matches when it is within 1 px of the
  ratio in either dimension.
- `final` without `--force` pads finals that already exist, in place.
- The frame pivot moves with the art, so `layer` overlays still register to
  their base.
- `meta.json` and the atlas frame record `content`: the art's box inside the
  padded frame (`{ x, y, w, h }` in the atlas). Fit an icon, a nine-slice or a
  rig's part sizes to `content`. Place a world object by the full frame.
- The prompt asks for the ratio, so new art needs little padding.
- `ukiyo status` lists finals that do not match; `ukiyo pack` warns.

Pick a ratio that suits most assets of the kind. For fixed-height kinds that
stand on the ground, a ratio at least as wide as the widest asset pads only at
the sides, so heights and ground points do not change.

Final pixel size = units × `atlas.unit` × `atlas.scale`. With unit 64 and
scale 2, a 1.5-unit visitor is 192 px tall in the atlas and 96 CSS px on a
2x phone.

### Ship scale

`atlas.shipScale` is optional. When it is set and lower than `atlas.scale`,
`pack` resamples (lanczos3) the finals of each group that packs at
`atlas.scale`, writes `shipScale` to the atlas `meta.scale` and the master
scale to `meta.masterScale`. A game that keeps px numbers measured on the
finals converts them with `meta.scale / meta.masterScale`. `pack` also scales
every px field it writes: the frame size, `content`, `source`, the light
points, `meta.iso.tile`, and a part's `x`, `y`, `joint`, base size and clip
`dx`/`dy`. `pivot`,
`anchor` and `detail` are shares, so they do not change.

- The finals stay at `atlas.scale`. They are the masters.
- A group in `groupScale` with a scale other than `atlas.scale` (for example
  `critters: 4`) ships at its own scale, without a resample.
- The `drawn` floor and the stale-scale check still use `atlas.scale`.
- `ukiyo stale` compares each frame with its final resampled to the ship scale.

Example: `"scale": 3, "shipScale": 2` keeps 3x masters and ships 2x atlases,
which use 44% of the GPU memory of 3x atlases.

## References (in `ukiyo.json`)

```json
"references": {
  "anchors": ["docs/references/style-anchor.png"],
  "lockAnchors": false,
  "firstTarget": false,
  "auto": { "max": 2, "match": ["kind"], "perTarget": 1, "since": "2026-10-25", "requireGate": false },
  "includePending": false,
  "max": 4,
  "maxImages": 5,
  "framing": true
}
```

| Field | Default | Meaning |
|---|---|---|
| `anchors` | `[]` | Sent with every call. File paths relative to `ukiyo.json`, or `<target>/<asset>` ids. Same entry forms as the manifest `references`. |
| `lockAnchors` | `false` | Send the anchors with every call, first, even when a target sets `referencesMode: "replace"` or `"none"` or a call uses `--refs-only`. They do not count against `max` or `maxReferences`; `maxImages` still caps the call. Only `--no-refs` drops them. Set it when the anchors are the style gauge. |
| `firstTarget` | `false` | Also send the first target's `ref.png`, else its `raw.png`. Skipped when that target has a rejected asset and no `ref.png`. |
| `auto.max` | `2` | The most automatic picks per call. `0` turns them off. |
| `auto.match` | `["kind"]` | Which assets qualify: `kind` (same kind), `group` (same atlas group), `tag` (a shared `tags` entry). |
| `auto.perTarget` | `1` | The most picks from one target, so the picks come from different sheets. |
| `auto.since` | none | Only assets generated on or after this ISO date. Set it after a style change, so old art is not picked. |
| `auto.requireGate` | `false` | Only assets of targets whose last gate passed (see `gates` in the README). |
| `includePending` | `false` | Automatic picks may use pending assets. `--pending-refs` sets it for one run. |
| `max` | `4` | The most reference images per call, not counting the input image of an edit. |
| `maxImages` | `5` | The most images per call in total, including the input image. Set it to what the provider accepts. |
| `framing` | `true` | Give the frame aspect, content box and game size of each asset reference in the prompt. |

Without a `references` section, ukiyo sends the first target's `ref.png` or
`raw.png` as the only reference, as before.

Order of the images in a call, and precedence when `max` cuts the list:

1. the input image of an edit (`edit`, `animate`, a `layer`, `split` or
   `puppet` edit, a `parts` sheet with `reference`), then the `character` of a
   strip or a puppet limb. The character does not count against `max`, and only
   `--no-refs` removes it;
2. `anchors`;
3. `--ref` on the command line;
4. the target's `references`;
5. the first target (`firstTarget`);
6. automatic picks.

Rules:

- Automatic picks are finals (`final/<asset>.png`) of `sheet`, `single`,
  `strip`, `backdrop` and `parts` targets. Overlays of `layer` targets and
  pieces of `split` and `puppet` targets are never picked. They are sorted by same kind,
  then same group, then shared tag, then same declared aspect, then the most
  recent approval (`reviewedAt`), then id. The same project state gives the
  same list.
- Approved assets only, unless `includePending` or `--pending-refs`. An
  explicit id (`anchors`, `references`, `--ref`) may be pending.
- A rejected asset is never sent, from any source. `ukiyo prompt` lists it
  under `not used`.
- A target never gets its own assets, and never the base it is an edit of
  (a layer's or a split's base is already the input image). `edit` and
  `animate` may use other assets of the same target through `--ref`.
- The same picture is sent once, even under two names (same SHA-256).
- An asset reference is sent flattened on the target's background, at the
  full size of its final PNG, so the model sees its frame.

The role in the prompt:

| Role | Given to | Prompt wording |
|---|---|---|
| `style` | files, the first target, assets of another kind and group | "is a style reference" |
| `proportions` | assets of the same kind | "match the proportions and framing of this asset", with its frame and size |
| `family` | assets of the same group or tag | "draw the new art in the same family as this asset" |
| `character` | the `character` of a strip, the base of a puppet limb | the approved character: keep its body shape, size and colours |

Per request, on `gen`, `all`, `edit`, `animate` and `prompt`:

| Flag | Effect |
|---|---|
| `--ref <ref>` | Add a reference. Repeatable, or comma-separated. |
| `--no-refs` | Send no reference images. An edit still sends its input image. |
| `--refs-only <ref>` | Send only these. Skips anchors, the manifest list, the first target and automatic picks. |
| `--max-refs <n>` | Override `max` for this run. |
| `--pending-refs` | Automatic picks may use pending assets. |

`plan` and `redo` generate no images and take no reference flags. Pass the
flags to the `gen` that follows a `redo`.

`meta.json` records the images of the last call as `references` on the target
and on each asset it made: `n` (position), `id`, `path`, `role`, `source`
(`edit`, `anchor`, `request`, `explicit`, `first-target`, `auto`), `status`
and `sha256` (first 16 hex digits). `ukiyo proof --details` shows them and
marks a file that changed since.

## Output layout

```
art/generated/<target>/
  raw.png            the generated image
  frames/<name>.png  per-asset regenerations (edit, animate)
  cut/<name>.png     cut out, background removed
  final/<name>.png   trimmed, aligned, resized, padded to the declared aspect
  meta.json          prompt, references, boxes, sizes, anchors, content boxes, review status, notes
  registered/joints.png  joint check of a puppet
  motion.gif         every clip of a puppet, a rigged `parts` target or a split
  sheet.png          contact sheet

art/proofs/<id>/     boards and GIFs of `ukiyo proof`; ignored by git
```
