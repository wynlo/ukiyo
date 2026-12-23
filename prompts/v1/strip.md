TASK:
Create one animation frame strip of a single game character: {{subject}}.
Draw the SAME character exactly {{frames.length}} times in one horizontal row, one pose per frame, in this order:
{{#each frames}}
{{n}}. {{name}}: {{pose}}{{#if facing}}, {{facing}}{{/if}}
{{/each}}
{{#if iso}}

{{> iso}}
{{/if}}

{{> head}}

CANVAS AND LAYOUT:
{{> canvas}}
{{frames.length}} frames in a single horizontal row, evenly spaced, same size, same camera, same scale, feet on one shared invisible baseline.
Keep every frame isolated with wide crop-safe gaps. Frames must not touch.
No labels, numbers, text, ground line, scene, or decorative filler.

CHARACTER RULES:
Identical design in every frame: same colours, same {{#if style.lineless}}edges{{else}}outline weight{{/if}}, same proportions, same accessories.
{{#if iso.facings}}Only the pose and the direction change.{{else}}Only the pose changes.{{/if}} Keep the head size constant.
{{#if character}}
The character is the approved character in the character reference image. Its body is the same in every frame: same shape, same width and height, same place over the feet. {{#if iso.facings}}Only the direction, the limbs, the face and the tilt of the body change.{{else}}Only the limbs, the face and the tilt of the body change.{{/if}}
Every limb grows out of the body in one smooth shape, with the thickness and length it has on the approved character. No gap, joint line or ball joint where a limb meets the body. Small limbs stay small.
{{/if}}
{{> outline}}
{{#unless iso}}
Face the viewer or turn three-quarter.
{{/unless}}
{{> tint}}

{{> negative}}

FINAL CHECK:
Exactly {{frames.length}} frames of one identical character, in order, separate and crop-safe.
{{> additional}}
