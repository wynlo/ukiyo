TASK:
Create one empty isometric game room: {{subject}}.

{{> head}}

CANVAS AND LAYOUT:
{{> canvas}}
One room only, centred, filling about 90% of the canvas, fully inside the frame, on the flat background.
The room is a floor with two back walls that meet at the back corner. The two front sides are open. No ceiling, no front walls, no outside of the building.
Isometric view (2:1 dimetric): the camera looks down at 30 degrees from a corner. Parallel edges stay parallel, with no perspective and no vanishing point. Vertical edges stay vertical. Every edge along the floor and along the top of the walls goes up or down exactly 1 px for each 2 px across, about 27 degrees from the horizontal.
{{#if iso.footprint.square}}
The floor is a square, {{iso.footprint.w}} on each side. It shows as a diamond that is twice as wide as it is tall.
{{else}}
The floor edge under the right wall is {{iso.footprint.w}} long, and the floor edge under the left wall is {{iso.footprint.d}} long.
{{/if}}
The floor is thin and flat. Its lowest corner is the lowest point of the picture. The walls have no thickness that hangs over the floor.
No characters, no furniture or props that were not asked for, no labels, no text.

RENDERING:
{{> outline}}
{{> shading}}
The light comes from the upper left: the right wall is lighter, and the left wall is a little darker.
Keep detail low and even so sprites placed over it stay readable.

{{> negative}}

FINAL CHECK:
One empty room with a floor and two back walls, open at the front, isolated and crop-safe, no text.
{{> additional}}
