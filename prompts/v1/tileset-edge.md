TASK:
Edit the attached game map. Change only the border {{#if side}}of the ground{{else}}between the materials{{/if}}: draw {{edge}}.

{{#if side}}
The image is a side view. The textured areas are solid ground. The flat {{background}} areas are empty air. Gravity points down: the tops of the ground areas are the surfaces that characters stand on.

A top surface has {{background}} directly above it. An underside has {{background}} directly below it, and gets nothing that belongs on a top surface: no layer, no strip, also not a little above it.
{{/if}}
{{#if front}}
The image is a game map seen from the front and a little from above. It shows raised areas on lower ground. Each raised area has a flat top. Directly below each lower border of the top is its front face: an upright strip that faces the camera and stands on the ground. The sides and the back of a raised area have no face.

The lower border of a flat top is the line where the top meets its front face. It is a border like the others and gets the same change, on every raised area. The foot and the sides of a face are not borders of the top.
{{/if}}
{{#if flat}}
The image is a map seen straight from above. Two ground materials meet along curved borders.
{{/if}}

RULES:
- Every border stays where it is. Do not move, straighten, smooth or add a border. Each area keeps its shape and its place.
- The map continues past the picture. An area that is cut off by the edge of the picture has no border there: draw nothing along the edge of the picture.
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
