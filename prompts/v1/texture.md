TASK:
Create one flat, repeating game texture: {{subject}}.

This is a surface, not an object. It fills the whole canvas. Rules below about isolated assets, silhouettes, spacing and a solid background do not apply to it.

{{> head}}

CANVAS AND LAYOUT:
Output size {{size}}, square. The material covers the whole canvas and continues past all four edges. No border, no margin, no background, no vignette.
{{#if wall}}
Seen straight from the front, with no perspective.
{{else}}
Seen straight from above, with no perspective and no horizon.
{{/if}}
The pattern repeats: the left edge continues at the right edge, and the top edge continues at the bottom edge.

TEXTURE RULES:
The game shows the whole canvas only about {{shown}} px wide. Draw large, simple shapes: about {{across}} of them across the canvas. Fine detail would turn into noise.
Even everywhere. The same scale, density and brightness in every part of the canvas.
Even light. No light from one side, no bright centre, no dark corners, no large shadows.
No single detail that stands out. A large stone, a flower or a crack would show again in every repeat.
Low contrast and calm, so characters and props placed on it stay readable.
{{#if style.lineless}}
No outlines.
{{/if}}

RENDERING:
{{> shading}}

{{> negative}}

FINAL CHECK:
Only {{subject}}, edge to edge, even in light and density. No objects, no characters, no text.
{{> additional}}
