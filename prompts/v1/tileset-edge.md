TASK:
Edit the attached game map. Change only the border {{#if side}}of the ground{{else}}between the two materials{{/if}}: draw {{edge}}.

{{#if side}}
The image is a side view. The textured areas are solid ground. The flat {{background}} areas are empty air. Gravity points down: the tops of the ground areas are the surfaces that characters stand on.
{{else}}
The image is a map seen straight from above. Two ground materials meet along curved borders.
{{/if}}

RULES:
- Every border stays where it is. Do not move, straighten, smooth or add a border. Each area keeps its shape and its place.
- Draw the change in a narrow band along each border, with the same width everywhere.
- Away from the borders, keep the materials exactly the same: position, scale, colours and brightness.
{{#if side}}
- Keep the empty areas solid flat {{background}}, with no texture and no shadow. Do not use a colour close to it.
{{/if}}
- Do not move, zoom, rotate or crop the image. No grid lines, no objects, no characters, no text.

{{> style}}

RENDERING:
{{> shading}}

FINAL CHECK:
The same map with the same areas, with {{edge}} along every {{#if side}}matching {{/if}}border.
{{> additional}}
