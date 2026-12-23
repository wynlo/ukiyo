# Wiring an atlas into Phaser

`ukiyo pack` writes `<atlas.dir>/<group>.png` and `<group>.json` in the
TexturePacker JSON hash format. Each frame carries `pivot` (0..1 fractions),
which Phaser applies as a custom pivot.

## Load

```ts
preload() {
  this.load.atlas('cafe', '/assets/atlas/cafe.png', '/assets/atlas/cafe.json');
}
```

## Draw

```ts
// Frame names: "<target>/<asset>" for sheets and strips, "<target>" for single and backdrop.
const counter = this.add.image(x, y, 'cafe', 'cafe-counter');
counter.setOrigin(0.5, 1); // or read pivot from the JSON meta

const fox = this.add.sprite(x, y, 'cafe', 'cafe-guest-fox/idle').setOrigin(0.5, 1);
this.anims.create({
  key: 'fox-walk',
  frames: [{ key: 'cafe', frame: 'cafe-guest-fox/step-a' }, { key: 'cafe', frame: 'cafe-guest-fox/step-b' }],
  frameRate: 6,
  repeat: -1,
});
fox.play('fox-walk');
```

## Scale

The atlas is authored at `atlas.scale` (default 2). Either render the canvas
at device pixel ratio and use frames 1:1, or `setScale(1 / atlas.scale)` on
each sprite. Do not use `pixelArt: true`. The sprites are smooth raster art, not pixel art.

## Reading pivots from the JSON

```ts
const json = this.cache.json.get('cafe-json'); // load the .json separately as 'cafe-json' if needed
const frame = json.frames['cafe-guest-fox/idle'];
sprite.setOrigin(frame.pivot.x, frame.pivot.y);
```

Phaser also sets `frame.customPivot` when `pivot` is present, so
`sprite.setOrigin()` with no arguments uses it.

## Content box

A frame of a target with a declared `aspect` is padded with transparent
pixels to that ratio. The frame's `content` (`{ x, y, w, h }` in frame px) is
the art's box inside it. Phaser copies it to `frame.customData.content`:

```ts
const content = sprite.frame.customData.content; // { x, y, w, h }
const fit = 24 / Math.max(content.w, content.h);   // fit the art, not the padding
```

Place a sprite by the full frame. Fit an icon, a nine-slice or a rig's part
sizes to `content`.

## Multipart props

The outputs of a `split` target carry `part` in their atlas frame:

```json
"prop-bell-rope/bell": { "frame": { "x": 265, "y": 192, "w": 99, "h": 99 }, "...": "...",
  "part": { "base": "shrine-feat-tall/bell-rope", "baseWidth": 513, "baseHeight": 256,
            "x": 207, "y": 26, "joint": { "x": 49, "y": 8 }, "z": 1, "role": "piece", "mode": "detach" } }
```

- `base`, `baseWidth`, `baseHeight`: the frame it was cut from, and its size.
- `x`, `y`: this frame's top-left on the base frame, in base px.
- `joint`: the point the piece turns about, in this frame's px.
- `z`: draw order. The plate is 0; negative draws behind it.
- `role`: `plate` (the base without its moving pieces), `add` or `piece`.
- `mode`: what the plate keeps under the piece (see the manifest reference).
- `parent`: the piece this one hangs from.

Draw a prop as a container at the base sprite's position. Put each output at
its offset from the base's centre, turn it about its joint, and nest a
piece's children in a group so they turn with it:

```ts
const k = 1 / atlasScale; // world px per atlas px
const cx = (part.x + frame.w / 2 - part.baseWidth / 2) * k;
const cy = (part.y + frame.h / 2 - part.baseHeight / 2) * k;
const piece = scene.add.image(cx, cy, key, name).setScale(k);
// turn about the joint: offset from the piece's centre
const jx = (part.joint.x - frame.w / 2) * k;
const jy = (part.joint.y - frame.h / 2) * k;
```

The `body` of a puppet can also carry `part.bend`, an end that bends along a
curve:

```json
"bend": { "id": "tail", "from": { "x": 633, "y": 298 }, "to": { "x": 38, "y": 260 }, "lagMs": 220 }
```

`from` and `to` are in the frame's px. Draw the body as a
`Rope` with 48 columns along the line `from` -> `to`, and write its `vertices`
(Phaser 4 has no `Mesh`). A Rope needs WebGL. Art before `from` does
not move. For each column, add its share of the turn, then step along the new
direction:

```ts
let { x, y } = bend.from;
let turn = 0; // radians
const dx = (bend.to.x - bend.from.x) / n;
const dy = (bend.to.y - bend.from.y) / n;
for (let i = 0; i < n; i++) {
  // angleAt: the clip's `a` for bend.id, in degrees. Wrap a negative time in a loop, and use 0 in a one-shot clip.
  const step = (angleAt(time - (bend.lagMs * (i + 0.5)) / n) * Math.PI) / 180 / n;
  const mid = turn + step / 2;
  x += dx * Math.cos(mid) - dy * Math.sin(mid);
  y += dx * Math.sin(mid) + dy * Math.cos(mid);
  turn += step;
  // Column i + 1 is at (x, y). Turn its vertices about that point by `turn`.
}
```

A frame with `part.face` is other art for the limb with that id, in the same
place. Do not draw it as a part of its own. When a clip has
`faces[limb]`, take the last entry with `t` at or before the clip time and
draw that frame in place of the limb. An `id` of `null` is the limb's own frame.

A clip with `linear: true` has straight lines between its keys. Other clips
ease each key with a cosine.

The `body` of a front view can carry `part.turn`, the turn from the side view:

- `turn.side` is the `body` frame of the side view puppet.
- Play `turn.clips.side` on the side view and `turn.clips.front` on the front view, with the same clock.
- Show the side view before `turn.swap[0]` and from `turn.swap[1]`. Show the front view between them.
- Put the joint of the front body at the joint of the side body plus `turn.offset`.
- The side view ends mirrored (`sx` is -1). Then flip its container, and stop the clip.
- For the turn back, play the same clips from the end to the start, with no flip.

A piece with a `material` also carries `part.rig`: its material's motion
bands and chain lag, so a game can move it with no per-prop code:

```json
"rig": { "material": "hanging", "lag": 120, "stagger": 100,
         "rest": { "kind": "swing", "amount": [0.8, 1.3], "periodMs": [3000, 4200] },
         "use":  { "kind": "swing", "amount": [2.5, 4.5], "periodMs": [600, 900], "durationMs": [1600, 2400] } }
```

Pick a value in each band per piece (seeded by the frame name, so pieces of
one material never move in step). Start a piece's `use` impulse `lag` ms per
level of its chain after the root, plus `stagger` ms per sibling of the same
material. `kind` is the project's own motion name: map it to your engine's
loops (swing to a pendulum, flicker to a quick scale, glow to an add-blend
alpha). Find a sprite's prop by its frame: the pieces whose `part.base` is
that frame.

When a split has no `plate` output (every piece is `cover`), draw the base
sprite under the pieces. Bake a shadow or a hit box from the base sprite, not
from the pieces, so they do not move with a piece.

## Isometric art

`json.meta.iso.tile` is the width of a grid cell in atlas px. A frame that `drawn`
made larger than the grid has its own cell width in `iso.tile`. A frame with a
footprint has its pivot on the centre of the footprint.

```ts
const json = this.cache.json.get('yard-json');
const T = json.meta.iso.tile * scale; // scale: 1 / atlas scale

/** The screen position of a grid point. */
const toScreen = (x: number, y: number) => ({ x: ((x - y) * T) / 2, y: ((x + y) * T) / 4 });

/** Draws a frame with the back corner of its footprint on cell (x, y). */
function place(name: string, x: number, y: number, mirrored = false) {
  const { pivot, iso } = json.frames[name];
  const [w, d] = mirrored ? [iso.footprint[1], iso.footprint[0]] : iso.footprint;
  const at = toScreen(x + w / 2, y + d / 2);
  const image = this.add.image(at.x, at.y, 'yard', name).setOrigin(pivot.x, pivot.y);
  const size = T / (iso.tile ?? json.meta.iso.tile);
  image.setScale(mirrored ? -size : size, size);
  return { image, x, y, w, d };
}
```

Mirroring swaps the footprint: a 2x1 stall covers 1x2 cells. Mirror with a
negative `scaleX`, which turns the frame about its pivot. `iso.flip` is the
direction that the mirrored frame shows.

An `iso-wall` has its pivot on the lower end of the back corner. Draw `left` at
`toScreen(0, y)` and `right` at `toScreen(x, 0)`. The next panel is `iso.length`
cells further along the same axis. Draw walls after the floor and before
everything else.

### Draw order

Sorting by screen y is correct only when all objects cover one cell. For larger
footprints, compare the cells: `a` is behind `b` when it ends before `b` starts
on either axis.

```ts
type Placed = { image: Phaser.GameObjects.Image; x: number; y: number; w: number; d: number };
const behind = (a: Placed, b: Placed) => a.x + a.w <= b.x || a.y + a.d <= b.y;

function setDepths(items: Placed[]) {
  const left = new Set(items);
  let depth = 0;
  while (left.size) {
    const all = [...left];
    // An object that has nothing behind it. The fallback is for overlapping footprints.
    const next = all.find((a) => all.every((b) => a === b || !behind(b, a) || behind(a, b))) ?? all[0]!;
    next.image.setDepth(depth++);
    left.delete(next);
  }
}
```

A character has no footprint. Give it a small one, such as 0.5x0.5, around the
grid point it stands on. Run `setDepths` again when an object moves to another
cell.

## Textures and tilesets

`ukiyo pack` writes each `texture` and `tileset` to its own files, named after
the target.

```ts
this.load.image('grass', '/assets/atlas/grass.png');
this.load.image('grass-path', '/assets/atlas/grass-path.png');
this.load.json('grass-path-data', '/assets/atlas/grass-path.json');

// A texture that repeats.
this.add.tileSprite(0, 0, width, height, 'grass').setOrigin(0).setTileScale(1 / 2); // 1 / atlas scale
```

A tileset has one tile for each way to set four corners. Keep a grid of cells
in the game (`1` is the upper material), and draw a second grid that is half a
tile up and left of it. Each drawn tile covers the corners of four cells.

```ts
const { tileWidth, tileHeight, margin, spacing } = this.cache.json.get('grass-path-data').meta.tileset;
const cell = (x: number, y: number) => cells[y]?.[x] ?? 0;
const data = Array.from({ length: rows + 1 }, (_, y) =>
  Array.from({ length: columns + 1 }, (_, x) =>
    cell(x - 1, y - 1) + cell(x, y - 1) * 2 + cell(x - 1, y) * 4 + cell(x, y) * 8));

const map = this.make.tilemap({ data, tileWidth, tileHeight });
const tiles = map.addTilesetImage('grass-path', 'grass-path', tileWidth, tileHeight, margin, spacing)!;
// The tile index is the corner mask.
map.createLayer(0, tiles, -tileWidth / 2, -tileHeight / 2);
```

When a cell changes, set the four tiles around it again with `putTileAt`.

### Front view

A tileset with `view: "front"` draws the front face of each raised area. When
`height` is over 0.5, the face continues below the corner tiles. Draw its tiles
on a second layer, at the same position as the first one:

```ts
const { faces } = this.cache.json.get('wall-data').meta.tileset;
const front = Array.from({ length: rows + 1 }, () => Array<number>(columns + 1).fill(-1));
for (let y = 0; y <= rows; y++) {
  for (let x = 0; x <= columns; x++) {
    // Whether the raised area ends in the left and in the right half of this tile.
    const left = cell(x - 1, y - 1) && !cell(x - 1, y);
    const right = cell(x, y - 1) && !cell(x, y);
    if (!left && !right) continue;
    const part = left && right ? 1 : left ? 2 : 0; // middle, right end, left end
    faces.forEach((_: object, row: number) => {
      if (front[y + 1 + row]) front[y + 1 + row][x] = 16 + row * 3 + part;
    });
  }
}
```

Characters behind the raised area are drawn before this layer, and characters
in front of it after.

### Tiled

Open `<target>.tsj` in Tiled and paint with its terrain set. In Tiled, a
terrain is painted on the corners of the tiles, so the map needs no second
grid. Phaser does not load external tilesets: turn on "Embed tilesets" in
Tiled's export options, then pass `margin` and `spacing` as above.

Isometric tiles overlap by 2 px on the map, so a scaled map has no lines
between them. Do not trim the tiles.

An isometric tileset with a `block` has tiles that are taller than the grid.
Tiled reads the grid size from the file. Use the diamond's size (`tileWidth`
and `tileWidth / 2`) as the tile size of the map.

## Effects

The data is described in [manifest.md](manifest.md#effects). Load the atlas
JSON a second time as JSON to read its `meta`:

```ts
this.load.atlas('shrine', '/assets/atlas/shrine.png', '/assets/atlas/shrine.json');
this.load.json('shrine-data', '/assets/atlas/shrine.json');
```

### Clips

`meta.animations` has a clip for each `strip` and `effect`.

```ts
const { animations } = this.cache.json.get('shrine-data').meta;
for (const [key, clip] of Object.entries(animations ?? {})) {
  this.anims.create({ key, frames: clip.frames.map((frame) => ({ key: 'shrine', frame })), frameRate: clip.fps, repeat: clip.loop ? -1 : 0 });
}
const flame = this.add.sprite(x, y, 'shrine', 'lantern-flame/f01').play('lantern-flame');
if (animations['lantern-flame'].blend === 'add') flame.setBlendMode(Phaser.BlendModes.ADD);
```

A clip with `loop: false` ends on a faint frame. Destroy the sprite on
`animationcomplete`.

### Light points

Each frame can have `lights`. Draw one glow for each point. `flicker` changes
its strength with time. The light of an `effect` frame has an `intensity` for
that frame, so read the lights of the current frame.

```ts
const glowOf = (sprite: Phaser.GameObjects.Sprite, light, content) => {
  const x = sprite.x + (content.x + light.x * content.w - sprite.frame.width * sprite.originX) * sprite.scaleX;
  const y = sprite.y + (content.y + light.y * content.h - sprite.frame.height * sprite.originY) * sprite.scaleY;
  return this.add.pointlight(x, y, Phaser.Display.Color.HexStringToColor(light.color).color, light.radius * content.w * sprite.scaleX * 6, light.intensity);
};

// In update(): `flicker` and `pulse`.
const change = (flicker, ms: number, seed: number) => {
  if (!flicker) return 1;
  const t = ((ms + seed * 137) % flicker.periodMs) / flicker.periodMs;
  const wave = flicker.kind === 'pulse' ? Math.sin(t * Math.PI * 2) : Math.sin(t * Math.PI * 2) * 0.6 + Math.sin(t * Math.PI * 6 + seed) * 0.4;
  return 1 + wave * flicker.amount;
};
glow.intensity = light.intensity * change(light.flicker, time, index) * phase.lights;
```

A light with `emitter` gives off particles from its top: start the emitter of
that name at `(x, y - radius)`.

### Animated textures

```ts
this.load.json('pond-data', '/assets/atlas/pond.json');
// After the JSON is loaded:
const { animation } = this.cache.json.get('pond-data').meta.texture;
this.load.spritesheet('pond-anim', `/assets/atlas/${animation.image}`, { frameWidth: animation.frameWidth, frameHeight: animation.frameHeight });

const water = this.add.tileSprite(0, 0, width, height, 'pond-anim', 0).setOrigin(0).setTileScale(1 / 2);
this.time.addEvent({ delay: animation.durationMs, loop: true, callback: () => water.setFrame((Number(water.frame.name) + 1) % animation.frames) });
```

Draw an `overlay` tileset on a layer above the water. Its empty corners show
the water.

With `caustics`, draw `<target>-caustics.png` two times over the water as
`tileSprite` with `ADD` blend and alpha 0.25. Move the two `tilePosition`
values at different speeds and directions.

For a smooth surface with no frames, use `<target>-noise.png` with a
displacement effect on the still texture, and scroll the noise.

### Maps

`meta.maps.normal` is a sheet with the frames of the atlas. Load it as the
normal map of the atlas texture:

```ts
this.load.atlas('shrine', ['/assets/atlas/shrine.png', '/assets/atlas/shrine_n.png'], '/assets/atlas/shrine.json');

this.lights.enable().setAmbientColor(0x5a6aa8);
sprite.setPipeline('Light2D');            // Phaser 3
// sprite.setLighting(true);              // Phaser 4
this.lights.addLight(x, y, 280, 0xffcc88, 1.4);
```

Phaser 3 has 10 lights by default (`maxLights` in the game config).

`meta.maps.emissive` has the lit pixels only. Load it as a second atlas with
the same JSON, and draw its frame over the sprite at night with no tint:

```ts
this.load.atlas('shrine-glow', '/assets/atlas/shrine_e.png', '/assets/atlas/shrine.json');
const glow = this.add.image(sprite.x, sprite.y, 'shrine-glow', sprite.frame.name).setOrigin(sprite.originX, sprite.originY).setBlendMode(Phaser.BlendModes.ADD).setAlpha(phase.lights);
```

`shadow` on a frame is an ellipse under the art:

```ts
const { shadow, content } = data.frames['stone-lantern'];
const at = (share: number, from: number, size: number, origin: number, full: number) => (from + share * size - full * origin);
this.add.ellipse(
  sprite.x + at(shadow.x, content.x, content.w, sprite.originX, sprite.frame.width) * sprite.scaleX,
  sprite.y + at(shadow.y, content.y, content.h, sprite.originY, sprite.frame.height) * sprite.scaleY,
  shadow.rx * content.w * 2 * sprite.scaleX, shadow.ry * content.h * 2 * sprite.scaleY, 0x000000, 0.3,
).setDepth(sprite.depth - 1);
```

### Particles

Map an emitter of `meta.emitters` to a Phaser emitter. Angles and speeds have
the same meaning in both.

```ts
const toPhaser = (e, view: Phaser.Geom.Rectangle, scale: number) => ({
  ...(e.clip ? { anim: e.clip } : { frame: e.frames }),
  lifespan: { min: e.lifespanMs[0], max: e.lifespanMs[1] },
  speed: { min: e.speed[0], max: e.speed[1] },
  angle: { min: e.angle - e.spread, max: e.angle + e.spread },
  gravityX: e.gravity[0],
  gravityY: e.gravity[1],
  scale: { start: e.scale[0] * scale, end: e.scale[1] * scale },
  alpha: { values: e.alpha },
  rotate: { onEmit: () => Phaser.Math.Between(0, 360) },
  blendMode: e.blend === 'add' ? 'ADD' : 'NORMAL',
  ...(e.burst || !e.rate ? { emitting: false } : { frequency: 1000 / (e.zone === 'point' ? e.rate : (e.rate * view.width) / 400) }),
  ...(e.zone === 'top' ? { emitZone: { type: 'random', source: new Phaser.Geom.Rectangle(view.x - view.width * 0.2, view.y - 20, view.width * 1.4, 1) } } : {}),
  ...(e.zone === 'area' ? { emitZone: { type: 'random', source: view } } : {}),
});

const e = data.meta.emitters.petals;
const frame = this.textures.getFrame('shrine', e.frames?.[0] ?? animations[e.clip].frames[0]);
const petals = this.add.particles(0, 0, 'shrine', toPhaser(e, this.cameras.main.worldView, e.size / Math.max(frame.width, frame.height)));
// A burst: petals.explode(e.burst, x, y);
```

`sway` and the turn rate `rotate` have no direct field. Add them in an
`onUpdate` callback of `x` and `rotate` if the look needs them.

### Scene

`scene.json` in the atlas folder has the times of day and the weather.

```ts
this.load.json('scene', '/assets/atlas/scene.json');

const phase = scene.phases.night;
const weather = scene.weather.rain;
const tint = Phaser.Display.Color.HexStringToColor(phase.tint).color;
for (const sprite of world) sprite.setTint(tint);            // or one ColorMatrix on the camera
for (const name of weather?.emitters ?? []) start(name);     // see "Particles"
// Lightning:
this.time.addEvent({ delay: weather.flash.everyMs, loop: true, callback: () => this.cameras.main.flash(120, 255, 255, 255) });
```

Multiply the strength of each light point by `phase.lights`, and the wind of
multipart props by `weather.wind`.

### Runtime-only effects

These effects need no asset from ukiyo. Phaser has them built in.

| Effect | Phaser 3.60 or later | Phaser 4 |
|---|---|---|
| Hit flash | `sprite.setTintFill(0xffffff)` for 80 ms | `setTintMode(Phaser.TintModes.FILL)` |
| Glow | `sprite.preFX.addGlow(color, 4)` | `Glow` filter |
| Shine | `sprite.preFX.addShine()` | `Actions.AddEffectShine` |
| Heat haze | `postFX.addDisplacement('<target>-noise')` | `Displacement` filter |
| Reflection | Draw the sprite again with `setFlipY(true)` inside a `water` box, with alpha 0.35 and a displacement effect. |
