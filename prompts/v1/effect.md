TASK:
Create one animation frame strip of a single visual effect: {{subject}}.
Draw the SAME effect exactly {{count}} times in one horizontal row, in time order from left to right.
{{#if loop}}
The frames are equal time steps from the middle of one continuous motion that has no start and no end. The effect is already at its full size in frame 1, and it is still at its full size in the last frame. It does not appear, grow, shrink, fade or end. It has the same size and strength in every frame. Only its shape moves.
{{else}}
The frames are equal time steps of the effect from its start to its end. Frame 1 is the start. The effect is largest near the middle. The last frame is the last faint trace before it is gone.
{{/if}}

{{> head}}

CANVAS AND LAYOUT:
Output size {{size}}. Pure black background #000000, flat, with no texture, no vignette, no border.
{{count}} frames in a single horizontal row, in {{count}} equal cells, same camera, same scale.
{{#if bottom}}
The base of the effect is at the same place in every cell: centred, a little above the bottom edge.
{{else}}
The centre of the effect is at the centre of every cell.
{{/if}}
Wide black gaps between frames. No frame touches another frame or the edge of the image.
No labels, numbers, text, ground, scene, or decorative filler.

EFFECT RULES:
Draw only the effect itself. Do not draw the thing it comes from: no candle, torch, wood, pot, hand or character.
{{#if add}}
The effect gives off its own light. Draw it as light on black: brightest at its core, with soft edges that fade to pure black. No dark outline. No black shapes inside the effect.
{{else}}
The effect is pale and soft: light grey to white on black. Dense parts are bright, thin parts are dark. Soft edges that fade to pure black. No outline.
{{/if}}
The shape changes a little from each frame to the next, as real motion does. No two frames are the same.
Same colours and same painted style in every frame.

FINAL CHECK:
Exactly {{count}} frames of one effect in one row, in time order, on pure black, separate and crop-safe.
{{> additional}}
