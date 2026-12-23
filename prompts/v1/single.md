TASK:
Create one production-ready {{#if iso}}isometric {{/if}}game sprite: {{subject}}.
{{#if iso}}

{{> iso}}
{{/if}}

{{> head}}

CANVAS AND LAYOUT:
{{> canvas}}
One asset only, centred, filling about 80% of the canvas, fully inside the frame.
{{#unless iso}}Front-facing view. {{/unless}}No ground line, no scene, no labels, no text.

SPRITE RULES:
Strong rounded silhouette, readable when shrunk.
{{> outline}}
{{> shading}}
{{> tint}}

{{> negative}}

FINAL CHECK:
Exactly one asset, complete, isolated, and crop-safe.
{{#if iso.footprint}}
No part is drawn flat from the front: no window, door, sign, board or awning has a level edge.
{{/if}}
{{> additional}}
