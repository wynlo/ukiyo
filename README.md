# ukiyo

A CLI that turns a manifest of sprites into reviewed, packed texture atlases.
It writes image prompts from your style file, generates the images, cuts them
into sprites, and packs the approved ones for Phaser, React or any engine that
reads a JSON hash.

![ukiyo dashboard](docs/cli.png)

![A generated sheet cut into sprites](docs/pipeline.png)

## Examples

Six projects in [`examples/`](examples), one style each. All are lineless.

| Example | Style |
|---|---|
| [`lucky-cat-shrine`](examples/lucky-cat-shrine) | Kawaii oblique, soft cel shading |
| [`ramen-inc`](examples/ramen-inc) | Same style, different game |
| [`zen-garden`](examples/zen-garden) | Soft watercolour |
| [`starfall`](examples/starfall) | Vinyl toy spaceships |
| [`neon-alley`](examples/neon-alley) | Cosy cyberpunk |
| [`runeforge`](examples/runeforge) | Toon RPG weapons, runes and rigged blob heroes |

![Lucky Cat Shrine](docs/examples/lucky-cat-shrine.png)

![Ramen Inc](docs/examples/ramen-inc.png)

![Zen Garden](docs/examples/zen-garden.png)

![Starfall](docs/examples/starfall.png)

![Neon Alley](docs/examples/neon-alley.png)

![Runeforge](docs/examples/runeforge.png)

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
ukiyo init --name "My Game"   # ukiyo.json, art/style.md, art/manifest.json
ukiyo doctor
ukiyo all                     # gen, cut, final, sheet; stops at review
ukiyo motion                  # GIFs of every clip of multipart art (final writes them too)
ukiyo proof                   # numbered PNG boards and GIFs of the art to review, in art/proofs/
ukiyo approve --proof 1 all --except 3
ukiyo pack                    # approved assets only
```

Run `ukiyo` with no arguments for the dashboard.

![Proof board](docs/proof.png)

| Command | Description |
|---|---|
| `init` | Write `ukiyo.json`, a starter style file and manifest. |
| `style` | Validate the style file. |
| `prompt <target>` | Print the prompt and its reference images. |
| `prompts [eject]` | List or copy the prompt templates. |
| `gen [targets]` | Generate raw images. Refuses a target whose frames cannot reach `drawn` x 3 px from one image (`--allow-small` skips this). |
| `import <file> --target <t>` | Bring in an image made elsewhere. |
| `animate [targets]` | Redraw strip frames as edits of the first frame. |
| `edit <target> <asset> "<text>"` | Change one asset. |
| `cut [targets]` | Cut out sprites and remove the background. |
| `final [targets]` | Trim, align and resize. The longest side is at least `drawn` x 3 px when the target sets `drawn`. Fails a target whose source has too little detail for it. |
| `motion [targets]` | Render `motion.gif` again: every clip of a puppet, rigged parts or a split, to confirm the motion. `final` writes it too. |
| `sheet [targets]` | Contact sheet. |
| `plan [targets]` | Plan multipart props. |
| `status` | Status table. Exits 1 while an asset or a part plan is pending or rejected. Open light point and wind reviews are listed only. |
| `pack [groups]` | Write atlases. Refuses a frame under its target's `drawn` x 3 px. |
| `size [targets] [--all]` | Estimate the px each frame gets from one image (`provider.limits`) and check it against `drawn` x 3. Exits 1 when a frame is too small. |
| `stale [--newer]` | List shipped atlas frames whose final has another size: `final` ran, `pack` did not. Exits 1 when there is one. |
| `all [targets]` | Every step up to review. |
| `redo <target> [asset]` | Delete outputs so they regenerate. A backup is kept. |
| `restore <target>` | Put back the outputs the last `redo` removed. |
| `prune [--apply] [--intermediates] [--to <dir>]` | List output files the manifest no longer uses: target folders with no manifest entry, and cut, final or registered files that are not outputs. `--apply` moves them to `~/.cache/ukiyo/archive/<project>/<time>/` with an `archive.json` list. `--intermediates` also moves `sheet.*`, `plan-grid.png` and `registered/`. `raw.png`, `frames/` and `meta.json` of a manifest target are never moved. |
| `proof [targets]` | Draw the art that waits for review into numbered PNG boards and GIFs in `art/proofs/<id>/`, for this project and each `ukiyo.json` below it. `--group`, `--status` and `--only art,multipart,lights,wind` filter. `--limit` sets the most numbers (default 48). `--details` adds the generated image with its cut boxes and the references. `--packed` adds GIFs from the packed atlas. The last 10 proofs are kept. |
| `approve <target> [assets]` | Approve assets. `--plan`, `--lights` and `--wind` approve the part plan, the light points, or the wind and light review instead. |
| `approve --proof <id> <numbers>` | Approve numbers of a proof: `3`, `2-5`, `1,4` or `all`, with `--except <numbers>`. Nothing is recorded when one of them changed after the proof. `reject` and `reset` take the same numbers. |
| `reject <target> [assets] --note <text>` | Reject assets with a note. Takes the same options as `approve`. |
| `reset <target> [assets]` | Set a review back to pending. Takes the same options as `approve`. |
| `doctor` | Check the setup. |

## Style file

`art/style.md` is the project's art direction: YAML front matter (palette,
linework, shading, banned traits, background colour) and a Markdown body that
goes into every prompt. See [`style.md`](skills/ukiyo/reference/style.md).

## Configuration

`ukiyo.json` in the project root. Only `project.name` is required.

```json
{
  "project": { "name": "My Game" },
  "provider": { "name": "codex" },
  "atlas": { "dir": "public/assets/atlas", "scale": 2, "unit": 64 },
  "kinds": {
    "furniture": { "height": 2, "anchor": "bottom-center", "aspect": "2:1" },
    "item": { "height": 0.75, "anchor": "center", "aspect": "1:1" }
  },
  "references": { "anchors": ["docs/references/style-anchor.png"] }
}
```

Every field is in the [manifest reference](skills/ukiyo/reference/manifest.md).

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

## Features

- **References.** Each generation sends reference images (anchors and
  approved finals) so new art matches old art.
- **Layered characters.** `layer` targets are edits of a shared base. They
  are packed as overlays and can be tint-ready.
- **Multipart props.** `split` targets cut an approved sprite into pieces
  with joints, so lanterns and paper strips can move. `ukiyo plan` picks the
  pieces. Below: props from the examples at rest, in a gust of wind, then
  each one used. Motion is scaled up 5x.
- **Characters with limbs.** A `puppet` target makes a moving character from
  approved art with one image. It removes the limbs, cuts them from the
  approved pixels, sets their joints, and adds preset clips such as `breathe`,
  `swim` and `wave`.
- **Rigged characters.** A `parts` target draws a character as separate
  parts: a round body, floating hands and feet, and each held item. Its `rig`
  places each part's joint on its parent, and its keyframed clips (`idle`,
  `attack`) move the body, hands and weapons together. `final` writes the
  same part data as a split. Below: Runeforge's five heroes and six glowing
  staffs.
- **Lights.** `final` finds lit regions in the art and `pack` writes them
  into the atlas.

![Multipart props moving about their joints](docs/examples/multipart.gif)

![Multipart props and their pieces](docs/examples/multipart.png)

![Runeforge heroes and staffs moving about their joints](docs/examples/runeforge.gif)

Engine notes: [`phaser.md`](skills/ukiyo/reference/phaser.md),
[`react.md`](skills/ukiyo/reference/react.md).

## Development

```bash
npm run typecheck
npm run build
npm run fixtures   # fake project in fixtures/out
npm run showcase   # renders docs/examples/
```

## Troubleshooting

See [`troubleshooting.md`](skills/ukiyo/reference/troubleshooting.md).

## License

[MIT](LICENSE)
