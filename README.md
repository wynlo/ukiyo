# ukiyo

ukiyo turns a manifest of sprites into reviewed, packed texture atlases. It
writes image prompts from your style file, generates the images, cuts them
into sprites, and packs the approved ones for Phaser, React or any engine that
reads a JSON hash.

It has two parts that use the same project files:

- **Ukiyo**, a macOS desktop app, to see the art, review it and follow the queue.
- **`ukiyo`**, a CLI, for every step of the pipeline.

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

![The Review view of the Ukiyo app, with a multipart shrine and its pieces](docs/app/review.png)

**Contents:** [How it works](#how-it-works) · [Requirements](#requirements) ·
[Installation](#installation) · [Usage](#usage) · [Desktop app](#desktop-app) ·
[Review](#review) · [Examples](#examples) · [Animated art](#animated-art) ·
[Effects](#effects) · [Textures and tilesets](#textures-and-tilesets) ·
[Isometric art](#isometric-art) · [Commands](#commands) ·
[Project layout](#project-layout) · [Style file](#style-file) · [Manifest](#manifest) ·
[Configuration](#configuration) · [Gates](#gates) · [Rate limit](#rate-limit) ·
[Queue](#queue) · [Development](#development) ·
[Troubleshooting](#troubleshooting)

## How it works

![A generated sheet cut into sprites](docs/pipeline.png)

| Step | Command | Result |
|---|---|---|
| 1. Generate | `ukiyo gen` | One image per target, from the style file and the manifest. |
| 2. Cut | `ukiyo cut` | Separate sprites with the background removed. |
| 3. Finish | `ukiyo final` | Sprites trimmed, aligned and resized. Moving art also gets a GIF. |
| 4. Review | `ukiyo proof`, or the Review view of the app | Numbered items to approve or reject. |
| 5. Pack | `ukiyo pack` | A PNG atlas and its JSON, with approved art only. |

- **Consistent style.** Each generation sends reference images (anchors and
  approved finals), so new art matches old art.
- **Layered characters.** `layer` targets are edits of a shared base. They
  are packed as overlays and can be tint-ready.
- **Animated art.** Props and characters can have moving parts. See
  [Animated art](#animated-art).
- **Effects.** Flames, steam, particles, animated water, light points, normal
  maps, times of day and weather. See [Effects](#effects).
- **Textures and tilesets.** Ground and wall textures that repeat, and 16-tile
  sets that join two of them, for top-down, side and isometric maps. See
  [Textures and tilesets](#textures-and-tilesets).
- **Isometric art.** Props, buildings, characters and rooms in a 2:1 view, with
  the footprint and the direction in the atlas. See
  [Isometric art](#isometric-art).
- **Protected art.** Approved art is kept when you generate a new version.
  `pack` ships the approved version until you approve the new one, and
  rejecting the new one restores it.
- **Size checks.** `ukiyo size` estimates whether one generated image has
  enough pixels for the size at which the game draws each sprite.

## Requirements

| | Desktop app | CLI |
|---|---|---|
| System | A Mac with Apple silicon | macOS, Linux or Windows |
| Node | Not required | 22.12 or newer |
| Image provider | Codex CLI | One of the three providers below |

Image providers:

- `codex` (default): [Codex CLI](https://github.com/openai/codex), logged in,
  with `image_generation` on. Each person uses their own login and has their
  own image quota.
- `openai`: set `OPENAI_API_KEY`.
- `manual`: copy the prompt with `ukiyo prompt <target> --copy`, then
  `ukiyo import` the image.

## Installation

There are three ways to install ukiyo:

| Method | Installs | Requires |
|---|---|---|
| [With an agent](#installation-with-an-agent) | The CLI, the skill and, on a Mac with Apple silicon, the app | An agent with a terminal, `git` and Node |
| [From source](#installation-from-source) | The same | `git` and Node |
| [From the `.dmg`](#installation-from-the-dmg) | The app only | A Mac with Apple silicon |

The app contains its own copy of the CLI, so the `.dmg` does not need Node or
this repository.

### Installation with an agent

Give this prompt to an agent that has a terminal, such as Claude Code:

```text
Install ukiyo from https://github.com/wynlo/ukiyo. Follow INSTALL.md in the repository.
```

[INSTALL.md](INSTALL.md) is the procedure. The agent clones the repository to
`~/ukiyo`, runs the setup script and installs the Codex CLI. You sign in with
`codex login` when the agent asks.

### Installation from source

```bash
git clone https://github.com/wynlo/ukiyo.git ~/ukiyo
cd ~/ukiyo
npm run setup
```

`npm run setup` does these steps:

1. It installs the packages and builds the CLI.
2. It links the `ukiyo` command and the Claude Code skill.
3. On a Mac with Apple silicon, it builds the app, installs it in
   `/Applications` and starts it. macOS does not block an app that is built on
   the same computer.

Then install the [Codex CLI](https://github.com/openai/codex), sign in and
check the installation:

```bash
npm install -g @openai/codex
codex login
codex features enable image_generation
ukiyo -C examples/axolotl/ukiyo.json doctor
```

For the CLI only, run `node scripts/update.mjs --setup --no-app`.

### Installation from the `.dmg`

1. Download `Ukiyo-<version>-arm64.dmg` from the
   [releases page](https://github.com/wynlo/ukiyo/releases/latest).
2. Open the `.dmg` and move Ukiyo to Applications.
3. Right-click Ukiyo in Applications and select Open. The build is not signed
   with an Apple developer certificate, so macOS asks one time. If macOS
   refuses, open System Settings, Privacy & Security, and select Open Anyway.
4. Complete the setup checklist that the app shows:
   1. Install the Codex CLI. "Copy command" gives the command for Terminal.
   2. Run `codex login` with your own account.
   3. Add a project: a folder with a `ukiyo.json`.

### Update

For an installation with an agent or from source, ask the agent to update
ukiyo, or run the command:

```bash
ukiyo update
```

The command pulls the new commits and builds the CLI. On a Mac it also builds
the app, replaces `/Applications/Ukiyo.app` and starts it again.
`ukiyo update --check` prints the new commits and changes nothing.
[UPDATE.md](UPDATE.md) is the procedure for an agent.

An app from the `.dmg` does not update itself. It reads the releases page once
a day and shows a "New version" button in the title bar. To update, install
the new `.dmg` in the same way.

## Usage

### New project

```bash
ukiyo init --name "My Game"   # writes ukiyo.json, art/style.md and art/manifest.json
ukiyo doctor                  # checks the setup
```

Edit `art/style.md` and `art/manifest.json`. Add `--view isometric` to `init`
for an isometric game.

### With the CLI

```bash
ukiyo all                     # gen, cut, final and sheet; stops at review
ukiyo proof                   # boards and GIFs in art/proofs/
ukiyo approve --proof 1 all --except 3
ukiyo reject --proof 1 3 --note "smaller handle"
ukiyo pack                    # writes the atlases
```

Run `ukiyo` with no arguments for the dashboard.

![ukiyo dashboard](docs/cli.png)

### With the app

1. Open **Targets**. Each row is one target of the manifest. The detail of a
   target has buttons for `gen`, `cut`, `final`, `pack` and `queue add`.
2. Open **Stage** to see the art at game scale.
3. Open **Review**. `A` approves and `R` rejects. A reject needs a note.
4. Select "Copy prompt" and paste it into the agent session. The prompt
   contains the rejects of the pass.
5. Open **Queue** to see the generations that wait for the image quota.

`ukiyo app` opens the installed app. See
[Getting started](docs/getting-started.md) for the steps of a new team member.

### With an agent

The ukiyo skill gives an agent session the full procedure: the manifest, the
generation, the queue and the pack. `npm run setup` links the skill for Claude
Code, and `ukiyo skill install --project` links it into one project.

- Ask for art in plain words, such as "add a stone lantern to the shrine
  group". The agent edits the manifest and runs the commands.
- The agent does not approve art. It sends the proof boards and GIFs, then
  waits for your review in chat or in the Review view of the app.
- A reject needs a note. The agent changes the subject and generates the art
  again.
- When the image quota is low, the agent adds the work to the queue and runs
  `ukiyo queue run` in the background.

To load an atlas in a game, see [`phaser.md`](skills/ukiyo/reference/phaser.md)
or [`react.md`](skills/ukiyo/reference/react.md).

## Desktop app

The app shows every project in one window. It lists the projects that you add
in Setup and each project in which a `ukiyo` command ran
(`~/.ukiyo/projects.json`). The project menu and the sort menu in the title
bar apply to all views.

### Queue view

![The Queue view with one queued generation](docs/app/queue.png)

The entries and the state of the queue of each project. The title bar shows
the reset time when the image limit is reached. You can add, remove, retry and
reorder entries. A click on a session title opens that Claude session.

### Review view

![The Review view with the pieces of a multipart prop](docs/app/review.png)

The same items as `ukiyo proof`, for all projects: art, tiles, multipart
plans, lights and wind. Moving art plays, with buttons for the bounds, the
joints, the pivot and the lights. A tileset shows as a map, and a click on a
corner changes its material. `A` approves and `R` rejects. A reject needs a
note. "Copy prompt" gives the rejects of the pass as a prompt for the agent
session.

### Targets view

![The Targets view with the frames of an effect](docs/app/targets.png)

Every target with its state: to review, to pack or done. The detail has the
assets with their review status, the generated image, the size report and the
next action. Its buttons run `gen`, `cut`, `final`, `pack` and `queue add`,
open the target in the Stage, and restore the files from before the last
`redo`. `⌘F` searches the targets.

### Stage view

![The Stage view with a flame effect](docs/app/stage.png)

One target in a Phaser scene, at game scale: the clips of multipart art, the
frames of a strip or an effect, a tileset as a map, a texture as a plane.
Space plays or pauses, the arrow keys step, and `+` and `-` zoom. The toolbar
shows the bounds, the pivot and an onion skin, sets the speed and the
background, and exports a PNG of the frame or a GIF of the clip.

### Jobs view

The commands that the app started, with their output.

### Menu bar item

<img src="docs/app/panel.png" alt="The menu bar panel with the review count and the queue of each project" width="300">

The menu bar item shows the count of items that wait for review, the reset
time when the image limit is reached, the running entries and the entries that
need attention. It stays when the window closes.

### Limits

- The app does not start the queue. A session runs `ukiyo queue run`.
- The app cannot edit the manifest. Edit `art/manifest.json` in the project.
- The app has no control for `--allow-small`, `--no-gates` or
  `--allow-pending`, and the bridge refuses those flags.
- When the image quota is at 80% or more, the app adds a generation to the
  queue and does not start it.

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

Ten projects in [`examples/`](examples). `harbor-market` has outlines, and the others are lineless.

| Example | Style |
|---|---|
| [`axolotl`](examples/axolotl) | Soft plush pet with moving gills, limbs and tail |
| [`cat-koi`](examples/cat-koi) | Soft plush pet with front and side views |
| [`lucky-cat-shrine`](examples/lucky-cat-shrine) | Kawaii oblique, soft cel shading, with ground tilesets, a flame and incense smoke |
| [`ramen-inc`](examples/ramen-inc) | Same style, different game |
| [`zen-garden`](examples/zen-garden) | Soft watercolour |
| [`tea-yard`](examples/tea-yard) | Flat isometric tea house, with walls, a room and a fox in two directions |
| [`harbor-market`](examples/harbor-market) | Isometric harbour at dusk, with shops, a boat, an animated sea, a shop room and a sailor in more than one direction |
| [`starfall`](examples/starfall) | Vinyl toy spaceships |
| [`neon-alley`](examples/neon-alley) | Cosy cyberpunk |
| [`runeforge`](examples/runeforge) | Toon RPG weapons, runes and rigged blob heroes |

![Lucky Cat Shrine](docs/examples/lucky-cat-shrine.png)

![Ramen Inc](docs/examples/ramen-inc.png)

![Zen Garden](docs/examples/zen-garden.png)

![Tea Yard](docs/examples/tea-yard.png)

![Harbor Market](docs/examples/harbor-market.png)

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

## Effects

ukiyo draws the art of an effect and writes the other values as data in the
atlas. A game applies the data at run time.

<table>
  <tr>
    <td align="center"><img src="docs/examples/effect-flame.gif" alt="A candle flame that loops" height="180"></td>
    <td align="center"><img src="docs/examples/effect-smoke.gif" alt="Pale incense smoke that loops" height="180"></td>
    <td align="center"><img src="docs/examples/effect-water.gif" alt="Pond water with ripples on 3 x 3 tiles" height="180"></td>
    <td align="center"><img src="docs/examples/effect-sea.gif" alt="Sea water with ripples on 3 x 3 tiles" height="180"></td>
  </tr>
  <tr>
    <td align="center"><code>effect</code>, <code>add</code> blend</td>
    <td align="center"><code>effect</code>, <code>alpha</code> blend</td>
    <td align="center">Animated <code>texture</code></td>
    <td align="center">Animated <code>texture</code></td>
  </tr>
</table>

These are the GIFs that `ukiyo proof` writes for
[`lucky-cat-shrine`](examples/lucky-cat-shrine) and
[`harbor-market`](examples/harbor-market).

| Effect | Set in | Output of `pack` |
|---|---|---|
| Clip of a flame, sparks or steam | An `effect` target | Frames `f01` to `f08` and a clip in `meta.animations` |
| Light points | `rig.lights` and `rig.materials` in `ukiyo.json` | `lights` on each frame, with `flicker` and `emitter` |
| Particles | `particles` on a target | An emitter in `meta.emitters` |
| Animated water | `animate` on a `texture` target | `<target>-anim.png`, `<target>-noise.png` and optional caustics |
| Water regions | `rig.water` in `ukiyo.json` | `water` boxes on a frame, for shimmer and reflections |
| Normal and emissive maps, shadow | `maps` on a target | `<group>_n.png`, `<group>_e.png`, and `shadow` on the frame |
| Wind | The wind review of `ukiyo plan` | `wind` on a frame: the materials that the wind moves |
| Time of day and weather | `scene` in `ukiyo.json` | `scene.json` in the atlas folder |

### Effect clips

An `effect` target is one effect that gives light or is soft. It is drawn alone
on black, with no object that carries it.

```json
{ "target": "lantern-flame", "compose": "effect", "kind": "fx", "group": "shrine",
  "subject": "a small candle flame", "frames": 8, "fps": 12 }
```

- **Loop.** An image model does not draw frames that end where they start.
  `gen` makes two images, and `cut` makes a loop with no jump from their frames.
  Set `"loop": false` for a burst that plays once.
- **Blend.** `add` (default) draws the clip as light. `alpha` draws it over the
  art behind it, for steam, pale smoke and dust.
- **Transparency.** `cut` takes the alpha of each pixel from its brightness, so
  glow and soft edges stay. Dark smoke does not work. Use a `strip` for it.
- **Light.** `final` finds one light for each frame of an `add` clip, so the
  light changes with the flame.
- **Review.** The frames are one clip. You approve or reject all of them
  together, and `proof` writes a GIF of the clip.

[`lucky-cat-shrine`](examples/lucky-cat-shrine) has a `lantern-flame` and an
`incense-smoke` target.

### Particles

`particles` on a `sheet`, `single`, `strip` or `effect` target makes its art
the particles of an emitter.

```json
{ "target": "petals", "compose": "sheet", "kind": "fx", "group": "shrine",
  "assets": ["a pink cherry petal", "a pale cherry petal"],
  "particles": { "preset": "petals", "rate": 8 } }
```

Presets: `rain`, `snow`, `petals`, `leaves`, `fireflies`, `embers`, `sparks`,
`dust`, `bubbles` and `smoke`. A value in `particles` overrides the value of
the preset.

### Lights and maps

`final` finds the lit regions of the art, and `pack` writes them to the frame
as light points. A material in `rig.materials` can set a `flicker` and an
`emitter` for its lights, such as embers from a flame.

```json
{ "target": "stone-lantern", "compose": "single", "kind": "prop", "group": "shrine",
  "subject": "a stone lantern with a lit window", "maps": ["normal", "emissive", "shadow"] }
```

- `normal`: a normal map of the atlas, for lights that move.
- `emissive`: the lit pixels only, to draw over the sprite at night.
- `shadow`: an ellipse on the ground under the art.

A normal map from flat painted art is an estimate. Examine it under a moving
light before you ship it.

### Animated water

`animate` on a `texture` target makes a loop from the approved texture. No
frame is generated, and each frame repeats on x and y.

```json
{ "target": "pond", "compose": "texture", "kind": "tile", "group": "ground",
  "subject": "calm pond water, soft pale ripples",
  "animate": { "frames": 4, "periodMs": 1200, "ripple": 0.02, "shimmer": 0.15 } }
```

`flow` moves the picture during the loop: `[0, 1]` on a wall texture is a
waterfall. `caustics` adds the light lines of shallow water. The sea of
[`harbor-market`](examples/harbor-market) is an animated texture.

### Scene

`scene` in `ukiyo.json` sets the times of day and the weather of the game.

```json
"scene": {
  "phases": { "day": {}, "night": { "tint": "#5a6aa8", "ambient": 0.45, "lights": 1 } },
  "weather": { "rain": { "emitters": ["rain"], "tint": "#b8c4d8", "wind": 1.6, "flash": { "everyMs": 9000 } } }
}
```

A phase sets the tint, the ambient light and the strength of the light points.
A weather entry names its emitters and sets the wind on multipart props.

Every field is in [Effects](skills/ukiyo/reference/manifest.md#effects) and
[`effect`](skills/ukiyo/reference/manifest.md#effect). The drawing code is in
[Phaser](skills/ukiyo/reference/phaser.md#effects).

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

`"view": "isometric"` selects a 2:1 view. Set it in `ukiyo.json` for the
project, or run `ukiyo init --view isometric`. A kind overrides the project,
and a target overrides its kind.

```json
{ "target": "tea-stall", "compose": "single", "kind": "furniture", "group": "yard",
  "subject": "a wooden tea stall", "footprint": [2, 1], "facing": "sw" }
```

### Footprint

`footprint` is the ground area in grid cells, `[w, d]`, in steps of 0.5. The
grid x axis goes down to the right, and the y axis goes down to the left.

- `gen` sends a guide image: a plain box with the size and the angle of the
  footprint.
- `final` makes the art as wide as its footprint and puts the pivot on the
  centre of the footprint. Set `width` for art that is wider than its
  footprint, such as a roof.
- `final` warns when the lower edges of the art are more than 4° from the grid.
- `pack` writes `iso.footprint`, `iso.facing` and `iso.flip` to the frame, and
  the width of a cell in px to `meta.iso.tile`.

`iso.tile` in `ukiyo.json` is the width of one cell in board units. It must
equal the `width` of the isometric tileset that the game uses.

### Facing

| `facing` | The subject faces | What shows |
|---|---|---|
| `se` | down to the right | front, on the right visible side |
| `sw` | down to the left | front, on the left visible side |
| `ne` | up to the right | back |
| `nw` | up to the left | back |

For a character, draw `se` and `ne`. The game mirrors `se` for `sw` and `ne`
for `nw`. A strip can set one direction for each frame with `facings`:

```json
{ "target": "fox", "compose": "strip", "kind": "visitor", "group": "yard",
  "subject": "a small round fox", "frames": ["idle-se", "idle-ne"], "facings": ["se", "ne"] }
```

A character has no `footprint`. It keeps the anchor of its kind and stands on
its feet at the bottom centre.

<img src="docs/examples/iso-sailor.gif" alt="A sailor who walks to the south-east and to the north-east" width="120">

The sailor of [`harbor-market`](examples/harbor-market) is one strip with
`se` and `ne` frames.

### Rooms, walls and ground

| Art | Target | Image |
|---|---|---|
| Room: a floor and two back walls | `backdrop` with a `footprint` | One generated image |
| The left and right walls of a room | `iso-wall`, from one approved front-facing panel | None |
| Ground tiles | `tileset` with an isometric view, projected from a top-down tileset | None |
| Flat picture or wall panel | A target with `"view": "front"` | One generated image |

Panels of an `iso-wall` in a row join with no gap. When the panel changes, run
`ukiyo final` for the wall and review it again.

### In the game

Sorting by screen y is correct only when all objects cover one cell. For
larger footprints, [Phaser](skills/ukiyo/reference/phaser.md#isometric-art) has
the code to place a frame on a cell, to mirror it and to set the draw order.

[`tea-yard`](examples/tea-yard) and [`harbor-market`](examples/harbor-market)
are isometric projects. Every field is in
[Isometric art](skills/ukiyo/reference/manifest.md#isometric-art).

## Commands

`ukiyo <command> --help` lists the options of a command. `[targets]` is
optional: with no target, the command takes every target of the manifest.

Global options go before the command:

| Option | Meaning |
|---|---|
| `-C, --config <path>` | The `ukiyo.json` to use. Default: the one in this folder or above it. |
| `--events` | Write each pipeline event as one JSON line, in place of the progress view. |
| `-V, --version` | Print the version. |

`prompt`, `plan`, `size`, `proof`, `stale`, `status` and `queue status` take
`--json` for output that a program reads.

### Project setup

| Command | Description | Options |
|---|---|---|
| `ukiyo` | Open the dashboard. | |
| `init` | Write `ukiyo.json`, a starter style file and a manifest. | `-n, --name <name>`. `--view front\|isometric`. `--force` overwrites files. |
| `doctor` | Check sharp, the configuration, the manifest, the output folder, the queue, the provider and the skill. Exits 1 when a check fails. | |
| `style` | Validate the style file and print it as JSON. | |
| `prompt <target>` | Print the prompt and the reference images that a generation sends. | `--copy` copies the prompt. `--json`. The [reference options](#reference-options). |
| `prompts` | List the versions of the prompt templates. | |
| `prompts eject [dir]` | Copy the templates into the project, to edit them. | |
| `skill install` | Link the Claude Code skill into `~/.claude/skills`. | `--project` links it into `.claude/skills` of this project. |
| `update` | Update an installation from source. See [Update](#update). | `--check`. `--no-app`. `--force`. |
| `app` | Open the installed desktop app (macOS). | |
| `bridge` | For the desktop app: requests as JSON lines on stdin, responses and events on stdout. | |

### Generate

| Command | Description | Options |
|---|---|---|
| `gen [targets]` | Generate the raw image of each target that has none. Refuses a target whose frames cannot reach `drawn` x 3 px from one image. | `--force` generates again. `--allow-small` skips the size check. The [reference options](#reference-options). |
| `import <file>` | Use an image from another tool as the raw image of a target. | `--target <name>` (required). `--asset <name>`: a layer id, `take-2` of an effect, or `repair` for the repair edit of a texture. |
| `animate [targets]` | Draw the frames of a strip again as edits of the first frame. | `--force` draws frames that exist. The reference options. |
| `edit <target> <asset> "<text>"` | Change one cut asset with an instruction. | The reference options. |
| `plan [targets]` | Score sprites, write part plans (`split` targets) for the complex ones, and propose the wind and light reviews. Needs `rig` in `ukiyo.json`. | `--score`: no labels and no plans. `--dry`: do not write the manifest. `--relabel`: ask the model again. `--label-all`: label every sprite. `--ignore-locks`, with `--dry`: plan locked targets too. `--json`. |
| `size [targets]` | Estimate the px that each frame gets from one image, and compare it with `drawn` x 3. Exits 1 when a frame is too small. | `--all` lists targets with no `drawn` too. `--json`. |

#### Reference options

`gen`, `animate`, `edit`, `all`, `prompt` and `queue add` take these options:

| Option | Meaning |
|---|---|
| `--ref <ref>` | Add a reference image: `<target>/<asset>` or a file path. Repeat it, or separate the values with commas. |
| `--refs-only <ref>` | Send only these reference images. |
| `--no-refs` | Send no reference image. An edit still sends its input image. |
| `--max-refs <n>` | The most reference images for each call. |
| `--pending-refs` | Automatic references can use art that is not approved yet. |

### Queue commands

| Command | Description | Options |
|---|---|---|
| `queue add gen <targets>` | Add `gen` for each target. See [Queue](#queue). | `--force`. `--priority <n>`: a higher number runs first. `--by <name>`: who adds it (default `UKIYO_BY`, else the OS user). `--session <id>`: the Claude session. The reference options. |
| `queue add animate <targets>` | Add `animate` for each strip target. | The same options. |
| `queue add edit <target> <asset> "<text>"` | Add `edit` for one cut asset. | The same options, without `--force`. |
| `queue [status]` | The state of the queue, the quota estimate and every entry. Exits 1 when an entry is failed, refused or stale. | `--json`. |
| `queue run` | Do the queued entries in sequence. Sleeps at the quota limit until the reset. | `--no-wait` exits at the limit. `--dry` prints the checks, the prompt and the references, and calls no provider. |
| `queue remove [entries]` | Remove entries by id or target. | `--done` removes every finished entry. |
| `queue retry <entries>` | Set failed entries back to queued. | |

### Process

| Command | Description | Options |
|---|---|---|
| `cut [targets]` | Find the sprites, cut them out and remove the background. | `--force` cuts again. |
| `final [targets]` | Trim, align and resize. The longest side is at least `drawn` x 3 px when the target sets `drawn`. Fails a target whose source has too little detail. `crop` is an alias. | `--force`. `--no-gates` skips the [gates](#gates). |
| `motion [targets]` | Render `motion.gif` again: every clip of a puppet, rigged parts or a split. `final` writes it too. | |
| `sheet [targets]` | Write a contact sheet. | `--open` opens the first sheet. |
| `all [targets]` | `gen`, `cut`, `final` and `sheet`. Stops at review, or packs when all assets are approved. | `--no-gates`. The reference options. |

### Review

| Command | Description | Options |
|---|---|---|
| `proof [targets]` | Draw the art that waits for review into numbered PNG boards and GIFs in `art/proofs/<id>/`, for this project and each `ukiyo.json` below it. The last 10 proofs are kept. | `--group <group>`. `--status pending\|rejected\|approved\|all`. `--only art,tiles,multipart,lights,wind`. `--limit <n>`: the most numbers (default 48, 0 for no limit). `--details` adds the generated image with its cut boxes and the references. `--packed` adds GIFs from the packed atlas. `--no-nested` leaves out the projects below this one. `--json`. |
| `approve [target] [assets]` | Approve assets of a target, or all of them when none are named. | `--plan`: the part plan of a split. `--lights`: the light points. `--wind [materials]`: the wind and light review; a value sets the wind materials, or `none`. `--light art\|none`: sets the light of that review. `--note <text>`. |
| `approve --proof <id> <numbers>` | Approve numbers of a proof: `3`, `2-5`, `1,4` or `all`. Nothing is recorded when one of them changed after the proof. | `--except <numbers>`. |
| `reject [target] [assets]` | Reject assets with a note. | The same options as `approve`. |
| `reset [target] [assets]` | Set a review back to pending. | The same options as `approve`. |
| `status` | The status table. Exits 1 while an asset or a part plan is pending or rejected. Open light and wind reviews, and approved finals that the atlas does not have yet, are listed only. | `--json`. |

### Pack and maintain

| Command | Description | Options |
|---|---|---|
| `pack [groups]` | Write the atlases, the texture and tileset files, the maps and `scene.json`. Refuses a frame under `drawn` x 3 px of its target. | `--allow-pending` includes art that is not approved, for a preview. `--allow-pending-plans`, with it: includes part plans that are not approved. `--allow-drop` removes frames that can no longer ship. |
| `stale` | List shipped atlas frames whose final has another size: `final` ran and `pack` did not. Exits 1 when there is one. | `--newer` also lists frames whose final file is newer than the atlas. `--json`. |
| `redo <target> [asset]` | Delete outputs so that they generate again. A backup is kept. | |
| `restore <target>` | Put back the outputs that the last `redo` removed. | |
| `prune` | List output files that the manifest no longer uses. `raw.png`, `frames/` and `meta.json` of a manifest target are never moved. | `--apply` moves them to `~/.cache/ukiyo/archive/<project>/<time>/` with an `archive.json` list. `--intermediates` also moves `sheet.*`, `plan-grid.png`, `motion.gif` and `registered/`. `--to <dir>` sets the archive folder. |

### Environment variables

| Variable | Purpose |
|---|---|
| `OPENAI_API_KEY` | The key of the `openai` provider. |
| `UKIYO_CACHE` | The folder of the rate limit state and the archive. Default `~/.cache/ukiyo`. |
| `UKIYO_HOME` | The folder of the project list. Default `~/.ukiyo`. |
| `UKIYO_BY` | The name that `queue add` records. |
| `UKIYO_NO_REMEMBER` | `1`: a command does not add its project to the project list. |
| `UKIYO_NO_REINSTALL` | `1` turns off the Stop hook that reinstalls the app in this repository. |

## Project layout

```
ukiyo.json                 the configuration
art/style.md               the art direction
art/manifest.json          the targets
art/generated/<target>/
  raw.png                  the generated image
  frames/<name>.png        images of one asset (edit, animate)
  cut/<name>.png           cut out, background removed
  final/<name>.png         trimmed, aligned and resized
  meta.json                prompt, references, sizes, review status, notes
  motion.gif               every clip of moving art
  sheet.png                contact sheet
art/proofs/<id>/           boards and GIFs of `ukiyo proof`; ignored by git
art/queue/                 the queue and its log; ignored by git
<atlas.dir>/<group>.png    the packed atlas, with <group>.json
<atlas.dir>/scene.json     times of day and weather, when `scene` is set
```

Keep `art/generated/` in git. `proof`, `redo` and `pack` read from it.

## Style file

`art/style.md` is the project's art direction: YAML front matter (palette,
linework, shading, banned traits, background colour) and a Markdown body that
goes into every prompt. See [`style.md`](skills/ukiyo/reference/style.md).

## Manifest

`art/manifest.json` is a list of targets. Each target is one generation job:

```json
[
  { "target": "cafe-items", "compose": "sheet", "kind": "item", "group": "cafe",
    "assets": ["a red teapot", "a green mug"], "names": ["teapot", "mug"] },
  { "target": "fox", "compose": "single", "kind": "visitor", "group": "cafe",
    "subject": "a round orange fox, arms held away from the body" },
  { "target": "fox-puppet", "compose": "puppet", "kind": "visitor", "group": "cafe",
    "base": "fox/fox", "subject": "a round orange fox",
    "limbs": ["left-arm", "right-arm", "tail"],
    "animations": { "idle": "breathe", "wave": "wave" } }
]
```

`group` sets the atlas. `compose` sets the type:

| `compose` | Result |
|---|---|
| `single` | One sprite. |
| `sheet` | Several sprites from one image. |
| `strip` | Animation frames, aligned to each other. |
| `effect` | A looping effect that gives light: a flame, sparks, steam. |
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
| `rig` | Materials and their motion for `ukiyo plan`, and the rules for lights and water regions. |
| `scene` | Times of day and weather. `pack` writes them to `scene.json`. |
| `gates` | Project commands that check finished art. |

See [`kinds`](skills/ukiyo/reference/manifest.md#kinds-in-ukiyojson),
[ship scale](skills/ukiyo/reference/manifest.md#ship-scale),
[`references`](skills/ukiyo/reference/manifest.md#references-in-ukiyojson),
[`rig`](skills/ukiyo/reference/manifest.md#multipart-rules-ukiyo-plan) and
[`scene`](skills/ukiyo/reference/manifest.md#scene).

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

`final` also has its own checks, which need no `gates` entry and are not skipped
by `--no-gates`. A texture whose join shows fails `texture-join` or
`texture-repair`. A failed check stops `approve` and `pack` like a failed gate.
See [texture](skills/ukiyo/reference/manifest.md#texture).

## Rate limit

Every ukiyo process on the machine shares one rate limit: at most
`provider.concurrency` calls at a time and `provider.gapMs` between calls,
across processes. A quota error with a reset time pauses the same kind of call
in every process until then: an image limit does not stop text calls, or calls
to another provider. The state is in `~/.cache/ukiyo/limiter` (`UKIYO_CACHE`
overrides the folder).

## Queue

The image quota of a Codex login is shared by every session and project on
the machine. A generation that meets the limit waits 3 minutes at most, then
stops. The queue holds such work in the project and does it after the reset.

```bash
ukiyo queue add gen onsen-bath-tall onsen-steam-tall --by "hot spring rooms"
ukiyo queue add gen prop-torii --force --ref shrine-stage/shrine-stage --priority 5
ukiyo queue add edit prop-torii prop-torii "make the rope thicker"
ukiyo queue add animate cat-koi --force
ukiyo queue run
ukiyo queue status
```

- **Entries.** `art/queue/queue.json` holds one entry for each target: the
  command, the target, the asset and the instruction (for `edit`), `--force`,
  the reference options, the priority, who added it and when. The folder has
  its own `.gitignore`, so the queue is not committed.
- **Start.** `queue add` adds entries only. `queue run` does them, and the
  session that added them starts it. It takes the highest priority first, then
  the oldest entry. At the quota limit it sleeps until the reset and
  continues. It exits when no entry can run. Its log is `art/queue/run.log`.
- **One generation at a time.** `art/queue/run.lock` permits one `queue run`
  for each project, and it uses one slot of the rate limit above. The runs of
  two projects, and a direct `ukiyo gen`, take turns.
- **Same work twice.** An entry for the same command and target (and asset,
  for `edit`) replaces the queued one.
- **Manifest changes.** `queue run` reads the manifest before each entry and
  uses the current one. An entry whose target or asset is gone becomes `stale`.
- **Failures.** A limit is not a failure. A failed entry is tried once more,
  then set to `failed`, and the queue continues. A target below `drawn` x 3
  is `refused`. A queued `animate` or `edit` without its cut input is
  `blocked` until `ukiyo cut` ran. When three entries fail in sequence,
  `queue run` stops.
- **Not in the queue.** `cut`, `final`, `proof`, the review and `pack`. Art
  from the queue is pending, as from `gen`.
- **Check without the provider.** `queue run --dry` prints the checks, the
  prompt and the references of each entry.

## Development

### CLI development

```bash
npm run typecheck
npm run build
npm run fixtures   # fake project in fixtures/out
npm run showcase   # renders the example images in docs/examples/
npm run check      # every check:* script in package.json
```

### App development

The app is an Electron project in `app/`.

```bash
npm --prefix app install
npm --prefix app run dev         # the app with hot reload
npm --prefix app run typecheck
npm --prefix app run reinstall   # builds the app and replaces /Applications/Ukiyo.app
npm run app:dist                 # app/release/Ukiyo-<version>-arm64.dmg
```

`UKIYO_SHOT=<file.png>` starts the app, writes a picture of the window and
exits. `UKIYO_SHOT_JS` runs a script in the page first, `UKIYO_SHOT_WAIT` sets
the delay in ms, and `UKIYO_SHOT_PANEL=1` takes the menu bar panel. The
pictures in `docs/app/` come from it, with `UKIYO_HOME` set to a folder that
lists the examples only.

The app talks to `ukiyo bridge`: one JSON line for each request on stdin and
for each response on stdout. The bridge opens no network port.
`npm run check:bridge` covers it.

## Troubleshooting

Desktop app:

| Problem | Solution |
|---|---|
| "Ukiyo is damaged" or "cannot be opened" | The download has the quarantine attribute. Right-click, Open. If that fails, run `xattr -dr com.apple.quarantine /Applications/Ukiyo.app`. |
| The Codex step stays open | The app looks for `codex` on the PATH and in the Homebrew and npm folders. Install it there, then open Setup again. |
| A project is not in the list | Add its folder in Setup, or run a `ukiyo` command in it. |
| The Stage shows "no final art yet" | Run `cut` and `final` for the target. The Stage reads `final/` only. |
| `ukiyo app` reports that the app is not installed | Install the app. See [Installation](#installation). |

For the pipeline, see
[`troubleshooting.md`](skills/ukiyo/reference/troubleshooting.md).

## License

[MIT](LICENSE)
