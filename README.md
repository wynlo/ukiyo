# ukiyo

A CLI that turns a manifest of sprites into reviewed, packed texture atlases.
It writes image prompts from your style file, generates the images, cuts them
into sprites, and packs the approved ones for Phaser, React or any engine that
reads a JSON hash.

<table>
  <tr>
    <td><img src="docs/examples/axolotl.gif" alt="Axolotl puppet moving its gills, limbs and tail" width="260"></td>
    <td><img src="docs/examples/cat-koi-front.gif" alt="Cat-koi puppet from the front, idle, swimming and turning" width="260"></td>
    <td><img src="docs/examples/cat-koi-side.gif" alt="Cat-koi puppet from the side, idle, swimming and flipping" width="260"></td>
  </tr>
  <tr>
    <td align="center"><a href="examples/axolotl">Axolotl</a></td>
    <td align="center"><a href="examples/cat-koi">Cat-koi, front</a></td>
    <td align="center"><a href="examples/cat-koi">Cat-koi, side</a></td>
  </tr>
</table>

These are `puppet` targets. ukiyo cut approved art into a body and limbs, set
the joints and added the clips.

**Contents:** [How it works](#how-it-works) · [Requirements](#requirements) ·
[Install](#install) · [Usage](#usage) · [Review](#review) ·
[Examples](#examples) · [Animated art](#animated-art) ·
[Textures and tilesets](#textures-and-tilesets) ·
[Isometric art](#isometric-art) · [Commands](#commands) ·
[Manifest](#manifest) · [Configuration](#configuration) ·
[Troubleshooting](#troubleshooting)

## How it works

![A generated sheet cut into sprites](docs/pipeline.png)

| Step | Command | Result |
|---|---|---|
| 1. Generate | `ukiyo gen` | One image per target, from the style file and the manifest. |
| 2. Cut | `ukiyo cut` | Separate sprites with the background removed. |
| 3. Finish | `ukiyo final` | Sprites trimmed, aligned and resized. Moving art also gets a GIF. |
| 4. Review | `ukiyo proof` | Numbered boards and GIFs to approve or reject. |
| 5. Pack | `ukiyo pack` | A PNG atlas and its JSON, with approved art only. |

- **Consistent style.** Each generation sends reference images (anchors and
  approved finals), so new art matches old art.
- **Layered characters.** `layer` targets are edits of a shared base. They
  are packed as overlays and can be tint-ready.
- **Animated art.** Props and characters can have moving parts. See
  [Animated art](#animated-art).
- **Textures and tilesets.** Ground and wall textures that repeat, and 16-tile
  sets that join two of them, for top-down, side and isometric maps. See
  [Textures and tilesets](#textures-and-tilesets).
- **Isometric art.** Props, buildings, characters and rooms in a 2:1 view, with
  the footprint and the direction in the atlas. See
  [Isometric art](#isometric-art).
- **Lights and wind.** `final` finds lit regions in the art and `pack` writes
  them into the atlas. `ukiyo plan` proposes which sprites the wind moves.
- **Protected art.** Approved art is kept when you generate a new version.
  `pack` ships the approved version until you approve the new one, and
  rejecting the new one restores it.
- **Size checks.** `ukiyo size` estimates whether one generated image has
  enough pixels for the size at which the game draws each sprite.

## Requirements

- Node 22.12 or newer.
- One image provider:
  - `codex` (default): [Codex CLI](https://github.com/openai/codex), logged in, with `image_generation` on.
  - `openai`: set `OPENAI_API_KEY`.
  - `manual`: copy the prompt with `ukiyo prompt <target> --copy`, then `ukiyo import` the image.

## Install

```bash
git clone https://github.com/wynlo/ukiyo.git
cd ukiyo
npm install
npm link
ukiyo skill install   # optional: Claude Code skill
```

## Usage

```bash
ukiyo init --name "My Game"   # writes ukiyo.json, art/style.md and art/manifest.json
ukiyo doctor                  # checks the setup
```

Edit `art/style.md` and `art/manifest.json`, then generate and review the art:

```bash
ukiyo all                     # gen, cut, final and sheet; stops at review
ukiyo proof                   # boards and GIFs in art/proofs/
ukiyo approve --proof 1 all --except 3
ukiyo reject --proof 1 3 --note "smaller handle"
ukiyo pack                    # writes the atlases
```

Run `ukiyo` with no arguments for the dashboard.

![ukiyo dashboard](docs/cli.png)

To load an atlas in a game, see [`phaser.md`](skills/ukiyo/reference/phaser.md)
or [`react.md`](skills/ukiyo/reference/react.md).

## Review

`ukiyo proof` draws the art that waits for review into PNG boards and GIFs. It
does not start a server. Each review has a number, and `approve`, `reject` and
`reset` take those numbers.

![Proof board](docs/proof.png)

- A number is refused when its art changed after the proof.
- Moving art has one number for its part plan and all its outputs.
- Light points and wind reviews have their own numbers.
- A new version of approved art is shown next to the approved one.

`ukiyo status` lists what is still open. Keep `art/generated/` in git, because
`proof`, `redo` and `pack` read from it. `art/proofs/` ignores itself.

## Examples

Nine projects in [`examples/`](examples). All are lineless.

| Example | Style |
|---|---|
| [`axolotl`](examples/axolotl) | Soft plush pet with moving gills, limbs and tail |
| [`cat-koi`](examples/cat-koi) | Soft plush pet with front and side views |
| [`lucky-cat-shrine`](examples/lucky-cat-shrine) | Kawaii oblique, soft cel shading |
| [`ramen-inc`](examples/ramen-inc) | Same style, different game |
| [`zen-garden`](examples/zen-garden) | Soft watercolour |
| [`tea-yard`](examples/tea-yard) | Flat isometric tea house, with walls, a room and a fox in two directions |
| [`starfall`](examples/starfall) | Vinyl toy spaceships |
| [`neon-alley`](examples/neon-alley) | Cosy cyberpunk |
| [`runeforge`](examples/runeforge) | Toon RPG weapons, runes and rigged blob heroes |

![Lucky Cat Shrine](docs/examples/lucky-cat-shrine.png)

![Ramen Inc](docs/examples/ramen-inc.png)

![Zen Garden](docs/examples/zen-garden.png)

![Tea Yard](docs/examples/tea-yard.png)

![Starfall](docs/examples/starfall.png)

![Neon Alley](docs/examples/neon-alley.png)

![Runeforge](docs/examples/runeforge.png)

## Animated art

`final` writes a `motion.gif` for each target below, to check its motion
before approval.

### Characters with limbs

A `puppet` target makes a moving character from approved art. One edit removes
the limbs. ukiyo then cuts them from the approved pixels and sets their joints.
The axolotl and the cat-koi are puppets.

- **Preset clips:** `breathe`, `swim`, `walk`, `wave`, `hop` and `flip`. You can
  also write your own keys.
- **Faces:** other art for the head, such as closed eyes.
- **Bending tail:** a tail that bends with the body and has no joint, such as a
  fish tail.
- **Turn:** a clip that turns the character between its side and front views.
- **Mirrored limbs:** one drawn limb, flipped for the other side.

Each face and each limb with `draw` uses one more image. See
[`puppet`](skills/ukiyo/reference/manifest.md#puppet).

### Multipart props

A `split` target cuts an approved sprite into pieces with joints, so lanterns
and paper strips can move. `ukiyo plan` picks the pieces. The GIF shows props at
rest, in a gust of wind, and then in use. Motion is scaled up 5x.

![Multipart props moving about their joints](docs/examples/multipart.gif)

![Multipart props and their pieces](docs/examples/multipart.png)

### Rigged characters

A `parts` target draws a character as separate parts: a round body, floating
hands and feet, and each held item. Its `rig` places each part's joint on its
parent, and its keyframed clips (`idle`, `attack`) move the body, hands and
weapons together. The GIF shows Runeforge's five heroes and six glowing staffs.

![Runeforge heroes and staffs moving about their joints](docs/examples/runeforge.gif)

## Textures and tilesets

A `texture` target is one material that repeats in both directions. The model
draws the material. `final` removes uneven light and joins the opposite edges.

A `tileset` target joins two approved textures with 16 tiles, one for each way
to set the four corners of a tile. One edit draws the border, such as grass
tufts over a path. `final` then makes the edges of all tiles match pixel by
pixel. A front view shows a raised area with its top and its front face, for
games that look at things from the front and a little from above. A side view
has one texture and empty space. An isometric tileset is
projected from a top-down one and uses no image.

`pack` writes each one as a PNG, a JSON and, for a tileset, a Tiled `.tsj` file.
See [`texture`](skills/ukiyo/reference/manifest.md#texture),
[`tileset`](skills/ukiyo/reference/manifest.md#tileset) and
[Phaser](skills/ukiyo/reference/phaser.md#textures-and-tilesets).

## Isometric art

![A tea yard drawn from the atlas of examples/tea-yard](docs/examples/tea-yard-scene.png)

Set `"view": "isometric"` in `ukiyo.json`, or run
`ukiyo init --view isometric`. A kind or a target can override the view.

```json
{ "target": "tea-stall", "compose": "single", "kind": "furniture", "game": "yard",
  "subject": "a wooden tea stall", "footprint": [2, 1], "facing": "sw" }
```

`footprint` is the ground area in grid cells. `gen` sends a guide image with that
area at the correct angle. `final` sets the size and the pivot from it, and
`pack` writes both to the atlas. An `iso-wall` target turns one front-facing
panel into the left and right walls of a room and uses no image. Isometric
ground tiles are `tileset` targets.

See [Isometric art](skills/ukiyo/reference/manifest.md#isometric-art) and
[Phaser](skills/ukiyo/reference/phaser.md#isometric-art).

## Commands

`-C <path>` before a command sets the `ukiyo.json` to use. `ukiyo <command>
--help` lists every option.

### Project setup

| Command | Description |
|---|---|
| `init` | Write `ukiyo.json`, a starter style file and manifest. `--view isometric` writes them for an isometric game. |
| `doctor` | Check the setup. |
| `style` | Validate the style file. |
| `prompt <target>` | Print the prompt and its reference images. |
| `prompts [eject]` | List or copy the prompt templates. |
| `skill install [--project]` | Link the Claude Code skill into `~/.claude/skills`, or into `.claude/skills` with `--project`. |

### Generate

| Command | Description |
|---|---|
| `gen [targets]` | Generate raw images. Refuses a target whose frames cannot reach `drawn` x 3 px from one image (`--allow-small` skips this). |
| `import <file> --target <t>` | Bring in an image made elsewhere. |
| `animate [targets]` | Redraw strip frames as edits of the first frame. |
| `edit <target> <asset> "<text>"` | Change one asset. |
| `plan [targets]` | Score sprites, write part plans for the complex ones, and propose the wind and light reviews. Needs `rig` in `ukiyo.json`. `--score` makes no part plans. `--dry` does not write the manifest. |
| `size [targets] [--all]` | Estimate the px each frame gets from one image (`provider.limits`) and check it against `drawn` x 3. Exits 1 when a frame is too small. |

`gen`, `animate`, `edit`, `all` and `prompt` take the reference options: `--ref`
adds an image, `--refs-only` replaces the list, `--no-refs` sends none,
`--max-refs` sets the limit, and `--pending-refs` allows art that is not
approved yet.

### Process

| Command | Description |
|---|---|
| `cut [targets]` | Cut out sprites and remove the background. |
| `final [targets]` | Trim, align and resize. The longest side is at least `drawn` x 3 px when the target sets `drawn`. Fails a target whose source has too little detail for it. |
| `motion [targets]` | Render `motion.gif` again: every clip of a puppet, rigged parts or a split, to confirm the motion. `final` writes it too. |
| `sheet [targets]` | Contact sheet. |
| `all [targets]` | `gen`, `cut`, `final` and `sheet`. Stops at review, or packs when all assets are approved. |

### Review

| Command | Description |
|---|---|
| `proof [targets]` | Draw the art that waits for review into numbered PNG boards and GIFs in `art/proofs/<id>/`, for this project and each `ukiyo.json` below it. `--group`, `--status` and `--only art,tiles,multipart,lights,wind` filter. `--limit` sets the most numbers (default 48). `--details` adds the generated image with its cut boxes and the references. `--packed` adds GIFs from the packed atlas. The last 10 proofs are kept. |
| `approve <target> [assets]` | Approve assets. `--plan`, `--lights` and `--wind` approve the part plan, the light points, or the wind and light review instead. |
| `approve --proof <id> <numbers>` | Approve numbers of a proof: `3`, `2-5`, `1,4` or `all`, with `--except <numbers>`. Nothing is recorded when one of them changed after the proof. `reject` and `reset` take the same numbers. |
| `reject <target> [assets] --note <text>` | Reject assets with a note. Takes the same options as `approve`. |
| `reset <target> [assets]` | Set a review back to pending. Takes the same options as `approve`. |
| `status` | Status table. Exits 1 while an asset or a part plan is pending or rejected. Open light point and wind reviews, and approved finals that the atlas does not have yet, are listed only. |

### Pack and maintain

| Command | Description |
|---|---|
| `pack [groups]` | Write atlases. Refuses a frame under its target's `drawn` x 3 px. `--allow-pending` includes assets that are not approved yet, for a preview. `--allow-drop` removes frames that can no longer ship. |
| `stale [--newer]` | List shipped atlas frames whose final has another size: `final` ran, `pack` did not. Exits 1 when there is one. |
| `redo <target> [asset]` | Delete outputs so they regenerate. A backup is kept. |
| `restore <target>` | Put back the outputs the last `redo` removed. |
| `prune [--apply] [--intermediates] [--to <dir>]` | List output files the manifest no longer uses: target folders with no manifest entry, and cut, final or registered files that are not outputs. `--apply` moves them to `~/.cache/ukiyo/archive/<project>/<time>/` with an `archive.json` list. `--intermediates` also moves `sheet.*`, `plan-grid.png`, `motion.gif` and `registered/`. `raw.png`, `frames/` and `meta.json` of a manifest target are never moved. |

## Style file

`art/style.md` is the project's art direction: YAML front matter (palette,
linework, shading, banned traits, background colour) and a Markdown body that
goes into every prompt. See [`style.md`](skills/ukiyo/reference/style.md).

## Manifest

`art/manifest.json` is a list of targets. Each target is one generation job:

```json
[
  { "target": "cafe-items", "compose": "sheet", "kind": "item", "game": "cafe",
    "assets": ["a red teapot", "a green mug"], "names": ["teapot", "mug"] },
  { "target": "fox", "compose": "single", "kind": "visitor", "game": "cafe",
    "subject": "a round orange fox, arms held away from the body" },
  { "target": "fox-puppet", "compose": "puppet", "kind": "visitor", "game": "cafe",
    "base": "fox/fox", "subject": "a round orange fox",
    "limbs": ["left-arm", "right-arm", "tail"],
    "animations": { "idle": "breathe", "wave": "wave" } }
]
```

`game` sets the atlas. `compose` sets the type:

| `compose` | Result |
|---|---|
| `single` | One sprite. |
| `sheet` | Several sprites from one image. |
| `strip` | Animation frames, aligned to each other. |
| `backdrop` | A full background, or an isometric room. |
| `texture` | A material that repeats in both directions. |
| `tileset` | 16 tiles that join two textures, or one texture and empty space. |
| `iso-wall` | The left and right walls of an isometric room, from one front-facing panel. |
| `layer` | Overlays on a shared base, such as hats or faces. |
| `split` | An approved sprite cut into moving pieces. |
| `parts` | A character drawn as separate parts, with an optional rig. |
| `puppet` | An approved character with moving limbs. |

Every field is in the [manifest reference](skills/ukiyo/reference/manifest.md).

## Configuration

`ukiyo.json` in the project root. Only `project.name` is required.

```json
{
  "project": { "name": "My Game" },
  "provider": { "name": "codex" },
  "atlas": { "dir": "public/assets/atlas", "scale": 2, "unit": 64 },
  "kinds": {
    "furniture": { "height": 2, "anchor": "bottom-center", "aspect": "2:1" },
    "visitor": { "height": 1.5, "anchor": "bottom-center" },
    "item": { "height": 0.75, "anchor": "center", "aspect": "1:1" }
  },
  "references": { "anchors": ["docs/references/style-anchor.png"] }
}
```

| Field | Purpose |
|---|---|
| `kinds` | Size, anchor and aspect ratio of each kind of sprite. `height` and `width` are in units of `atlas.unit` CSS px. |
| `view`, `iso.tile` | The camera of the art (`front` or `isometric`), and the width of an isometric grid cell. |
| `atlas.scale`, `atlas.shipScale` | Pixel ratio of the finals, and an optional lower one for the packed atlas. |
| `references` | Style anchors, and how approved art is picked as a reference. |
| `tints` | Sample colours that the proof uses to show tinted art. |
| `rig` | Materials and their motion, for `ukiyo plan`. |
| `gates` | Project commands that check finished art. |

See [`kinds`](skills/ukiyo/reference/manifest.md#kinds-in-ukiyojson),
[ship scale](skills/ukiyo/reference/manifest.md#ship-scale),
[`references`](skills/ukiyo/reference/manifest.md#references-in-ukiyojson) and
[`rig`](skills/ukiyo/reference/manifest.md#multipart-rules-ukiyo-plan).

## Gates

`gates` in `ukiyo.json` runs project commands after `ukiyo final` (and in
`ukiyo all`) for each target. `{target}` and `{config}` are replaced. Exit
code 0 passes. The result is stored in `meta.json` as `gate`. A failed gate
stops `pack` for the target (even with `--allow-pending`) and stops `approve`,
unless the gate sets `blocksPack: false`. A gate may also write review
fields into `meta.json`, for example to reject an asset with a note.

```json
"gates": [{ "name": "gauge", "command": "node tooling/art-measure/gauge-gate.mjs {target}", "blocksPack": false }]
```

`final --no-gates` and `all --no-gates` skip them.

## Rate limit

Every ukiyo process on the machine shares one rate limit: at most
`provider.concurrency` calls at a time and `provider.gapMs` between calls,
across processes. A quota error with a reset time pauses the same kind of call
in every process until then: an image limit does not stop text calls, or calls
to another provider. The state is in `~/.cache/ukiyo/limiter` (`UKIYO_CACHE`
overrides the folder).

## Development

```bash
npm run typecheck
npm run build
npm run fixtures   # fake project in fixtures/out
npm run showcase   # renders the example images in docs/examples/
npm run check      # every check:* script in package.json
```

## Troubleshooting

See [`troubleshooting.md`](skills/ukiyo/reference/troubleshooting.md).

## License

[MIT](LICENSE)
