---
name: ukiyo
description: "Use when a project needs game sprites, icons, backdrops, textures, tilesets, or frame animations made or updated with the ukiyo CLI: writing or editing art/manifest.json, generating art (Codex image_gen or pasted ChatGPT images), cutting sheets into sprites, running the review gate, packing atlases, or wiring ukiyo output into Phaser or React. Triggers: sprites, art pack, atlas, manifest, ukiyo, generate art, cut-outs, review sprites, frame strip, backdrop."
version: 0.1.0
---

# ukiyo

`ukiyo` is a CLI that turns a manifest of named sprites into reviewed, packed
atlases. It reads the project's style file, composes prompts, generates images
through the user's Codex CLI login, cuts sheets into sprites, removes backgrounds,
aligns animation frames, and packs atlases. Nothing is packed until the user
approves it.

Read `reference/style.md` before you edit `art/style.md`. Read
`reference/manifest.md` before you edit a manifest. Read
`reference/troubleshooting.md` when a step fails.

## Rules

1. Never call `codex` or an image API directly. Use `ukiyo gen`, `ukiyo animate`,
   or `ukiyo edit`.
2. Never run `ukiyo pack` while `ukiyo status` reports pending or rejected assets,
   unless the user asked for a throwaway preview (`--allow-pending`).
3. The review gate is the user's decision. Show the assets, stop the turn, wait.
4. Do not hand-draw replacement art. If a sprite is wrong, change its subject,
   add a note in `additionalDetails`, and regenerate.
5. Keep `art/generated/` in git. `proof`, `redo` and `pack` read from it.
6. Every new object gets a wind and light review through `ukiyo plan`. Do not
   leave it implicit, and do not approve it for the user.
7. Lights come from the art. Never place a light point by hand in game code.
   A light source gets one light per lit region (a window, a flame, a paper
   panel, a lantern body), found by `ukiyo final` from the `emits` materials
   and `rig.lights`, and packed into the frame as `lights`. A wrong point is
   fixed in the rules or with a locked `lights` entry in the manifest. See
   "Lights" in `reference/manifest.md`.
8. Particles belong to the game, not to a sprite. Do not ask for sparkles,
   stars, glints, dust, smoke or confetti around a subject: the game draws
   them over the sprite. Give a particle its own target or asset, and only
   when the user asks for one.
9. Set `drawn` on every new target that is not a `split`. It is the largest
   size in CSS px that any game draws the art at, on its longest side.
   `final` exports at least `drawn` x 3 px, and `pack` refuses a smaller frame.
   Read the drawn size from a recording of the game (if the project has one)
   or from the game code. Do not guess it. See "Drawn size" in
   `reference/manifest.md`.
10. Before you generate a target with `drawn`, run `ukiyo size <target>`. One
   image holds about 1.57 MP, so frames that share an image get fewer px.
   `gen` refuses a target whose frames cannot reach `drawn` x 3. Do the fix
   that the message names: fewer frames per image, one target per frame, or
   a nine-slice or tiles for art above the provider cap. Do not pass
   `--allow-small` to get past it.
11. After `final`, run `ukiyo pack` for the changed groups. `ukiyo stale` lists
   shipped frames whose final has another size.
12. When `ukiyo queue status` or `ukiyo doctor` shows the image quota at 80%
   or more, or a command stops on a limit, add the work with `ukiyo queue add`.
   Then start the queue: run `ukiyo queue run` as a background command of
   your session. Continue with work that needs no image. Do not run `gen`,
   `animate` or `edit` again for that work.
13. Art from the queue goes through the same review gate. Never approve it for
   the user. `ukiyo queue add` does not start the queue. Your session starts
   it with `ukiyo queue run`, and that command exits when no entry can run.
   When `ukiyo queue status` shows that the queue runs, do not start it again:
   the run of the other session takes your entries.

## Procedure

### 1. Preflight

```bash
ukiyo doctor
ukiyo queue status    # entries of other sessions, the quota estimate, the state of the queue
```

If there is no `ukiyo.json`:

```bash
ukiyo init --name "<project>"
```

Add `--view isometric` for an isometric game.

`init` writes a starter `art/style.md`. Write it with the user before you
generate anything. The Markdown body is the STYLE text in every prompt. The
front matter holds the palette, linework, rendering rules and banned traits. See `reference/style.md`.
If the project already has an art bible, copy its rules into the style file.
Run `ukiyo style` to validate it.

Prompt wording comes from ukiyo's versioned templates (`prompts.version`,
default `v1`). Do not edit files in ukiyo's `prompts/` folder for one project.
Run `ukiyo prompts eject` and edit the copies in the project instead.

For a lineless style (`linework.outlineColor: none`), do not set `stroke` on
targets: `stroke` draws a dark outline.

### 2. Write the manifest

Edit `art/manifest.json`. One entry per target. See `reference/manifest.md` for
the schema. Rules:

- `sheet`: 4 to 8 assets of one `kind` per sheet. Name assets with one noun
  phrase each ("tea leaf", "round oak table with two chairs").
- `strip`: one character, frames in order, `idle` first. Use 3 or 4 frames.
  Set `character` to the approved character so every frame keeps its body.
- `single`: one asset wider than 2 units, or anything that must be large.
- `backdrop`: a background band. Set `aspect`.
- `effect`: one effect on black that gives light or is soft, such as a flame,
  sparks or steam. `gen` makes two images and `cut` makes a loop from them.
  Set `loop: false` for a burst that plays once.
- `texture`: a material that repeats in both directions (grass, sand, a wall).
  Name only the material. Check the 3x3 repeat in the proof.
  For water, lava or fog, set `animate`: `pack` makes the loop frames from the
  approved texture, and no frame is generated.
- Particles (rain, snow, petals, embers): set `particles` with a `preset` on
  the `sheet`, `single`, `strip` or `effect` target that holds the particle art.
- Light at run time: set `maps` (`normal`, `emissive`, `shadow`) on a target.
  See "Effects" in `reference/manifest.md` for these, light flicker, water
  regions and the `scene` of `ukiyo.json`.
- `tileset`: 16 corner tiles that join two approved textures. Set `view` to
  `top-down`, `front`, `side` or `isometric`, and `edge` for what is drawn on the
  border. Use `front` for a game that sees things from the front and a little
  from above. It needs a `face` texture and a `height`.
  It uses one image, or none without `edge`. Approve the textures first.
- Isometric projects (`"view": "isometric"`): set `footprint` on props,
  buildings and rooms, and `facings` on character strips. Draw `se` and `ne`,
  and let the game mirror them. Use `iso-wall` for back walls. Generate one
  building first and check its angle in the proof. See "Isometric art" in
  `reference/manifest.md`.
- `layer`: overlays (outfits, hats, faces) for one shared base. One target per
  slot family. The base target comes first and is finalised first. Set `tint`
  when the game colours it at runtime.
- `puppet`: a character whose limbs move. Set `base` to the approved character,
  list its `limbs` by id (`left-arm`, `right-leg`, `tail`), and pick presets in
  `animations`. Set `bend` for a fish tail that curves with no joint,
  `faces` for a blink, and `turn` for a turn between a side view and a front
  view. It uses one image, and one more for each face and each limb with `draw`. Use it for a new character rig, and keep
  `parts` for held items and hats. Check `registered/joints.png` and
  `motion.gif` before approval.
- `split`: moving pieces of an approved asset (a lantern on a hook, paper
  strips, a canopy), cut by mask so they keep its pixels. Set a `joint` per
  piece. Use `plate` for a piece with art behind it, `add` for a new piece.
  `ukiyo final` rebuilds it every run; check `registered/` and the warnings.
- Subjects: no camera words (the `view` sets the camera), no text, no colours
  close to the style background, no particles around the subject.
- Set `group` (or the configured `groupBy` field) on every target. One atlas per
  group.

### 3. Generate

```bash
ukiyo size --all      # px per frame from one image, against drawn x 3
ukiyo gen             # every target; name targets to limit it
```

`gen` does not generate a target whose frames cannot reach `drawn` x 3. The
error gives the px per frame, the px needed and the fix.

Every call sends reference images with the prompt. See "References" below.
On a rate-limit pause of 3 minutes or less the CLI waits and retries by
itself. Do not run it again in parallel. On a longer limit the command stops.
With Codex, the CLI shows a warning at 80% and 95% of the image quota. The cap
is an estimate from the last limit hit. `ukiyo doctor` and `ukiyo queue status`
show the current count.

#### Queue

The image quota is shared by every session and every project on the machine.
Near the limit (rule 12), queue the work:

```bash
ukiyo queue add gen <targets...> [--force] --by "<session or task name>"
ukiyo queue add animate <targets...> [--force]
ukiyo queue add edit <target> <asset> "<instruction>"
ukiyo queue status
```

- `queue add` takes the reference options and `--priority <n>` (a higher
  number runs first). It refuses work that cannot run: an unknown target, a
  target below `drawn` x 3, a `gen` without `--force` when `raw.png` exists.
- The same work added again replaces the queued entry. It does not run twice.
- `queue add` adds entries only. `ukiyo queue run` does the entries in
  sequence, sleeps until the quota reset, continues, and exits when no entry
  can run. Run it as a background command of your session. One `queue run`
  for each project: a second one exits with `the queue runs already`.
- Entry statuses: `queued`, `running`, `done`, `failed` (after one retry),
  `refused` (size), `stale` (the target or asset is gone), and `blocked` (a
  queued `animate` or `edit` whose cut input is missing; run `ukiyo cut`).
- `ukiyo queue retry <id|target>` queues a failed entry again.
  `ukiyo queue remove <id|target>` removes an entry.
- `ukiyo queue run --dry` prints the checks, the prompt and the references of
  each entry, and calls no provider.

The queue only generates. When `ukiyo queue status` lists new art that is not
cut, run `ukiyo cut`, `ukiyo final` and `ukiyo proof` for those targets, then
stop for the review (section 5). The queue folder (`art/queue/`) is not in git.

The user may have the Ukiyo desktop app. It shows the queue and has the same
review gate. It is optional: still send each proof in chat, and still wait for
the user's decision. `ukiyo queue add` records the Claude session of the
process, and the app links an entry to it. Pass `--session <id>` only when
the entry belongs to another session.

Manual path (no Codex): `ukiyo prompt <target> --copy`, paste into ChatGPT,
attach the images listed under `IMAGES TO ATTACH` in that order, save the PNG,
then `ukiyo import <file> --target <target>`.

### References

Each generation call (`gen`, `all`, `edit`, `animate`, and the edits of
`layer` and `split` targets) sends reference images with the prompt. The
prompt names the role of each image: a style reference, an asset whose
proportions and framing to match (same kind), or an asset of the same family
(same atlas group or tag). For an asset reference the prompt also gives its
frame aspect, how much of the frame the art fills, and its size in the game.
`meta.json` records the list with file hashes, and `ukiyo proof --details`
shows the images.

The list, in order:

1. the input image of an edit;
2. `references.anchors` in `ukiyo.json` (the style anchor);
3. `--ref` on the command line;
4. `references` on the target in the manifest;
5. the first target's `ref.png` or `raw.png`, when `references.firstTarget` is
   true (the only reference when `ukiyo.json` has no `references` section);
6. automatic picks: approved finals of the same kind, then the same group,
   then the same aspect, then the most recent approval.

Rejected assets are never sent. A target never gets its own old images.

Check the list before you generate:

```bash
ukiyo prompt <target>            # prompt, then IMAGES TO ATTACH with ids, roles and hashes
ukiyo prompt <target> --json     # the same for a script
```

Add a reference when:

- a new asset must match one existing asset closely (a second lantern next to
  an approved one): `--ref shrine-feat-tall/stone-toro`;
- a new kind has no approved assets yet: point it at the nearest approved
  asset with `references` on the target;
- the user gives an image: `--ref path/to/image.png`.

Drop references when:

- the prompt asks for a different look on purpose (a UI icon set in a world
  style project): `referencesMode: "replace"` on the target, with its own list;
- the model copies the subject of a reference into the new image:
  `--max-refs 1`, or `--refs-only <anchor>`;
- the call is an exact edit that must keep the input as it is and the result
  drifts: `--no-refs`.

Use `--pending-refs` only when the user wants to match art that is not
approved yet. Do not add `references` to hide a bad style file: fix
`art/style.md` instead.

### 4. Process

```bash
ukiyo cut
ukiyo final
ukiyo sheet
```

`final` runs the project's `gates` (from `ukiyo.json`) on each target and
records the result in `meta.json`. A failed gate stops `pack` and `approve`
for the target. Read the gate output, fix the subject or the style file, and
generate again. Never skip a gate with `--no-gates` to get art through.

`cut` prints a warning when the detected component count differs from the
expected count. Run `ukiyo proof <target>` and check the boxes on its details
board before moving on. `ukiyo cut <target> --force` re-cuts after changing `cutout` settings
in `ukiyo.json`.

### 4b. Multipart rules

New complex art goes through `ukiyo plan`, not through hand-cut pieces.

1. The project's `ukiyo.json` needs a `rig` section: materials with their
   motion and pivot rule, per-kind `threshold` and `maxParts`, and score
   weights. See "Multipart rules" in `reference/manifest.md`. Do not add
   materials or values to ukiyo itself.
2. `ukiyo plan --score` to see the scores; `ukiyo plan <target>` to plan.
3. Read the output: dropped labels and "nothing moves" are normal. Then
   `ukiyo gen <split>` (only for plans with `fill` pieces), `cut`, `final`.
4. Run `ukiyo proof`, send the boards and GIFs to the user and stop. A plan they
   reject does not pack.
5. To tune one plan by hand, edit its pieces and set `locked: true` on them,
   or `plan.locked` on the target. `ukiyo plan` keeps them.
6. Lights: label a paper lantern `lantern` and a lit window, panel or flame
   `light` or `flame` (materials with `emits`). `ukiyo final` prints the
   light count per target; check it against the lit regions you can count
   in the art, then show the points: the proof draws them, numbered.
7. Wind and light review: every new or regenerated sprite gets one. After
   `ukiyo final`, run `ukiyo plan --score` (or `ukiyo plan`). It writes
   `effects` into `meta.json`: the wind materials that move the sprite (or
   `none`) and whether its light comes from the art. Check the proposal:
   keyword triggers can match inside other words. Send the wind
   boards of `ukiyo proof` to the user with the plans and stop. To change one,
   run `ukiyo approve <target> <asset> --wind paper,stem --light none`. See "Wind and
   light review" in `reference/manifest.md`.

### 5. Review gate (required)

```bash
ukiyo proof
```

It draws the art that waits for review into numbered PNG boards and GIFs, in
`art/proofs/<id>/`, and prints the files. No server and no browser. Send every
board and GIF to the user in chat, then stop the turn. Look at each one first.

- It covers this project and each `ukiyo.json` below it (`--no-nested` turns
  this off), newest art first, at most 48 numbers (`--limit`). Name targets, or
  use `--group`, `--status` and `--only art,multipart,lights,wind`, for less.
- A card shows the art, its 1x size, its tints and its warnings. When approved
  art has a new candidate, the card shows both.
- Multipart art (`puppet`, rigged `parts`, `split`) has one number for the part
  plan and all outputs, and one GIF. Do not ask for approval of multipart art
  without its GIF. Fix the cause when there is none but the art should move.
- `--details` adds the generated image with its cut boxes, and the references.
  `--packed` adds GIFs from the packed atlas.

Record the user's answer by number. Use these only for a decision the user gave
you:

```bash
ukiyo approve --proof 7 all --except 3
ukiyo reject --proof 7 3 --note "smaller handle"
```

When art changed after the proof, its number is refused and nothing is
recorded. Run `ukiyo proof` again and show the new art. For a
rejection with a note:

- Wrong subject or detail: edit the subject or add `notes` on the target, then
  `ukiyo gen <target> --force` for singles,
  or `ukiyo edit <target> <asset> "<instruction>"` for one asset on a sheet.
- Wrong pose in a strip: `ukiyo animate <target> --force`.
- Bad cut: adjust `cutout.threshold` or `cutout.mergeGap`, then
  `ukiyo cut <target> --force`. Approved art whose final changes goes back to
  `pending`.
- Bad layer: `ukiyo redo <target> <id>`, then `ukiyo gen <target>`, `cut`,
  `final`. Check the combinations board of the proof after every layer batch.

Re-run `ukiyo final` and `ukiyo proof` after any change.

`ukiyo approve <target> [assets]` and `ukiyo reject <target> [assets] --note
"..."` do the same by name. `--plan`, `--lights` and `--wind` set the part plan,
the light points, or the wind and light review. `ukiyo reset` sets a review back
to pending. `ukiyo redo` keeps a backup of the outputs; `ukiyo restore <target>`
puts it back when a generation after a redo fails.

Approved art is kept in `<target>/approved/` (final, cut and frame, with its
frame fields in `meta.json` as `approved`). `raw.png`, `frames/`, `cut/` and
`final/` hold the candidate that the gates and the user judge.

- `pack` ships the approved art while the candidate is pending or rejected.
  It never ships rejected art, also not with `--allow-pending`. A shipped
  frame with no approved art fails the pack and is named in the error.
- A rejected candidate (by a gate or `ukiyo reject`) moves
  to `rejected/`, and the approved art goes back into `cut/` and `final/`.
- When a base final changes, each split cut from it is marked `stale` in its
  `meta.json`. Redo its masks and lights (`ukiyo plan --relabel <base>`, or
  approve its plan on the new base), redo its plate
  (`ukiyo gen --force <split>`), run `ukiyo final <split>` and approve the new
  outputs. `pack` refuses split frames cut from another base than the one
  that ships.
- `ukiyo plan` names a new split `<prefix><target>-<asset>` when
  `<prefix><asset>` belongs to another target, and writes it after its base.

### 6. Pack and wire

```bash
ukiyo status
ukiyo pack
```

`status` exits 1 while an asset or a part plan is pending or rejected. `pack` writes
`<atlas.dir>/<group>.png` and `.json` (TexturePacker JSON hash with `pivot` per
frame). With `atlas.shipScale` set, `pack` resamples the master-scale finals
to that scale and writes it to `meta.scale` (see "Ship scale" in
`reference/manifest.md`). Games must read `meta.scale`, not a fixed scale. Engine notes: `reference/phaser.md`, `reference/react.md`.

### 7. Report

State what was generated, what is approved, what is pending or rejected, and
the atlas sizes. State what is still in the queue, and the reset time when the
queue waits for the quota. Do not restate the procedure.

## Update ukiyo

When the user asks to update ukiyo or the Ukiyo app, run `ukiyo update`. It
pulls the new commits, builds the CLI and, on a Mac, reinstalls and restarts
the app. `ukiyo update --check` changes nothing. When the command stops on
local changes (exit code 3), ask the user. See `UPDATE.md` in the repository.
