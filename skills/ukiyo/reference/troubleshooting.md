# Troubleshooting

## `ukiyo doctor` fails on codex

- `codex is not on PATH`: `npm i -g @openai/codex`.
- `not logged in`: run `codex login` in a terminal (the user must do this).
- `image_generation feature is off`: `codex features enable image_generation`.

## `codex produced no image`

The relay agent did not call the tool. Read the last lines in the error. Usual
causes: the prompt tripped a content check (change the subject wording), or
Codex asked a question instead of acting. Re-run `ukiyo gen <target> --force`.
If it repeats, set `provider.effort` to `medium` in `ukiyo.json`.

## Rate or usage limit

The CLI waits and retries three times when the wait is 3 minutes or less. On a
longer limit the command stops. Do not wait in the session. Add the work to
the queue:

```bash
ukiyo queue add gen <targets...>
ukiyo queue run       # as a background command of the session
ukiyo queue status
```

`queue run` sleeps until the reset and then continues. It only does missing
work: with `--force`, it keeps the images that the entry made before the limit.

## Queue entry is `blocked`

A queued `animate` needs the cut of the first frame, and a queued `edit` needs
`cut/<asset>.png`. Run `ukiyo cut <target>`, then `ukiyo queue run`.

## Queue entry is `refused`

One image cannot give each frame `drawn` x 3 px, or the command has nothing to
draw for the target. Do the fix in the message (`ukiyo size <target>` shows the
numbers), then run `ukiyo queue retry <id>`. Do not use `--allow-small`.

## Queue entry is `failed`

The entry failed twice. The error is in `ukiyo queue status`, and the provider
output is in `art/queue/run.log`. Fix the cause, then run
`ukiyo queue retry <id>`. When three entries fail in sequence, `queue run`
stops and the last entry stays queued: run `ukiyo doctor`.

## Queue: `the queue runs already (pid <pid>)`

One `queue run` for each project is correct. Do not start another. The run of
the other session takes your entries. In the state `waiting`, it sleeps until
the quota reset (`ukiyo queue status` shows the time).

## Queue: entries stay `queued`

`ukiyo queue status` shows `queue: not running`. No session runs the queue.
Run `ukiyo queue run` as a background command of your session.

## Queue: `queue run` hangs

Stop the `ukiyo queue run` process of your session. Its entry goes back to the
queue. Then run `ukiyo queue run` again.

## Detected N components, expected M

Run `ukiyo proof <target> --details` and look at the boxes on the generated
image.

- Too many boxes: two parts of one asset are separated (a cup and its saucer).
  Raise `cutout.mergeGap` (14 → 24) and `ukiyo cut <target> --force`.
- Too few boxes: assets touch. Lower `cutout.mergeGap`, or regenerate with
  `notes: "leave twice as much space between assets"`.
- Specks: stray dots become boxes. Raise `cutout.minArea`.

## Cream or green fringe around a sprite

Raise `cutout.threshold` (102 → 130) or `cutout.feather` (1.5 → 2.5), keep
`despill: true`, then `ukiyo cut <target> --force`.

## Pink or purple seam inside the sprite

A thin line of art colour mixed with the background (red beside magenta) sits
inside the sprite, too far from the background to be keyed out. Raising
`cutout.threshold` cuts holes instead. Set `cutout.unmix` on the target, then
`ukiyo cut <target> --force`:

```json
"cutout": { "threshold": 150, "unmix": { "radius": 3, "minMix": 0.12, "maxMix": 0.85, "maxResidual": 24 } }
```

`unmix` is off by default. It repaints a solid pixel with a neighbour's colour
when the pixel lies on the line from that colour to the background colour:

- `radius`: neighbour search radius in px (default 3).
- `minMix`, `maxMix`: the background share a blend may have (default 0.15 and
  0.85). Lower `minMix` to catch faint seams.
- `maxResidual`: the largest colour distance from that line (default 16).

Pixels that a clean neighbour of nearly the same colour, or two clean
neighbours of different colours, explain are left alone. Alpha does not
change. The project `cutout.unmix` sets a default for every target.

## Part of the sprite was removed

The subject contained a colour close to the background. Lower
`cutout.threshold`, or switch the whole project to chroma mode (see
`style.md`).

## Strip frames drift (size or design changes between frames)

Run `ukiyo animate <target> --force`. It regenerates every frame after the
first as an edit of the first frame, so the design stays the same.

If the body differs from the approved character, set `character` on the strip
and generate it again.

## Frames jitter when played

`final` aligns frames on the kind anchor. If the anchor is `center` for a
walking character, feet will move. Set the kind anchor to `bottom-center`.

## Atlas overflow

`pack` reports `(overflow)` for frames that did not fit `atlas.maxSize`.
Raise `maxSize` to 8192 or split the group with a different `group` value.

## Proof shows nothing

`ukiyo proof` shows pending art that has a final. Run `ukiyo final` first. Name
a target, or use `--status all`, to see approved art.

## Layer: weak registration or no new pixels

`final` warns when a layer edit does not line up with its base (fit below 0.8)
or when nothing new was found.

- Weak fit: the model moved, reshaped or recoloured the body. Redo the layer.
  If it repeats, add `notes: "do not change the body at all"`.
- No new pixels: the item is too close to the marker colour. Change `baseTint`
  to a colour far from the item, or lower `diffThreshold`.
- Body-coloured fringe in the overlay: raise `diffThreshold` (64 → 90).
- Parts of the item missing where it covers the body: lower `diffThreshold`.

## Puppet: warnings from `final`

Open `registered/joints.png` first.

- "drew the body again": the model changed the body. When limbs are cut from
  the approved art, this is an error and the old finals stay. Run
  `ukiyo gen --force <target>`. When every limb has `draw`, it is a warning, and
  `final` uses the whole edit as the body.
- "fits no limb": the body edit removed art that belongs to none of the limbs.
  Add the limb to `limbs`, or redo the body.
- "removed nothing": the limbs are still on the body. Make the `label` of each
  limb more exact, then run `ukiyo gen --force <target>`.
- "does not touch" or "hardly overlaps": a gap can show when the limb turns.
  Redo the limb. If it is a floating hand, set `"floating": true`.
- "lies almost fully over": set `joint`.
- "does not match the approved body": the limb can have the wrong size. Redo it.
- "not found": the body edit removed fewer areas than there are limbs. If two
  limbs touch in the approved art, set a `cut` box on each. If another part
  hides the limb, set `"draw": true`. If the limb is still on the body, redo
  the body.
- "may be swapped": the ids do not show which limb is which. Use `left-` and
  `right-`, or set `cut`.
- "does not show the body in the marker colour": the model drew the finished
  character. Redo the limb, or remove `draw`.
- Holes in a limb: its colour is close to the marker. Set `marker` to another
  colour, or lower `diffThreshold`.
- Marker colour on the edge of a limb: raise `diffThreshold`.

## Texture: the join shows

Run `ukiyo proof <texture>` and look at the 3x3 repeat.

- A line or a cut shape: set `"repair": true` and run `ukiyo gen <texture>`,
  then `ukiyo final <texture>`. This uses one image. A repair fits one image and
  one `flatten` value. After a change of either, `final` ignores it and warns.
- A light or dark spot in every repeat: raise `flatten` towards 1, then run
  `ukiyo final --force <texture>`.
- One detail that shows in every repeat: generate the texture again, and name
  only small, even shapes in `subject`.

## Tileset: the edit moved the borders

`final` warns when the edit changed the map away from its borders. Look at
`raw.png` (the map that was sent, with a margin of half a tile) and `frames/edge.png` (the edit). Run
`ukiyo gen --force <tileset>` for a new edit. Describe a narrower change in
`edge` when it happens again.

## Isometric: the art does not sit on the grid

Look at the picture "footprint and pivot" on the card in the proof.

- `final` warns about the angle of the lower edges: run
  `ukiyo gen --force <target>`. Check that the style file does not ask for a
  front-facing view (`ukiyo doctor`).
- The angle is correct but the pivot is wrong: set `origin`, then run
  `ukiyo final <target>`. This is common for art with an open base, such as a
  gate.
- The art is too small on its cells because a roof is wider than the footprint:
  set `width`.
- The art is too large on its tiles in the game: `iso.tile` differs from the
  `width` of the isometric tileset.

## Background colour left between posts or under a roof

`flood` mode removes only the background that touches the edge of the image. Set
`"cutout": { "mode": "chroma", "chroma": "<background colour>" }` to remove the
colour everywhere, then run `ukiyo cut --force <target>` and
`ukiyo final --force <target>`. The `threshold` must be below the difference
between the background and the closest colour in the art. Keep `despill` on:
without it, a thin line of the background colour stays on the edges.

## Isometric: `pack` stops on wall frames

The panel changed after the walls were made. Run `ukiyo final <iso-wall>` and
review the walls.
