ISOMETRIC VIEW:
This is isometric art (2:1 dimetric) for a game on a diamond grid. The camera looks down at 30 degrees from a corner. Parallel edges stay parallel, with no perspective and no vanishing point.
{{#if iso.footprint}}
Build each asset like a small model made of blocks. Three sides of every solid part show: its top, its left side and its right side.
Every straight edge has one of three directions. This applies to the main body and to every small part on it:
- An upright edge is vertical.
- An edge along a left side goes down to the right: exactly 1 px down for each 2 px across, about 27 degrees from the horizontal.
- An edge along a right side goes up to the right at the same angle.
No straight edge is horizontal. A level edge means that the part is drawn flat, as seen straight from the front. That is wrong in this view.
Only a sloped surface, such as a roof or a ramp, has edges in other directions.
A part that is flat on a wall (a window, a door, a shutter, a board, a plank, a poster) lies in that wall. It is a slanted parallelogram: its upright edges are vertical, and its top and bottom edges are parallel to the top and bottom edges of that wall. It is never a rectangle with level top and bottom edges.
A part that sticks out from a wall (a bracket, a beam, an awning, a shelf, a step, a hanging sign) leaves the wall in the direction of the other visible side. It is a thin block with a top, a left side and a right side, like every other part.
A board that hangs from a bracket is a thin slab. Its wide face slants like one of the two visible walls. It does not turn to face the viewer. It hangs in front of its wall and does not reach past the corners of the asset.
A round part follows the view too. A circle on a wall is a slanted ellipse. A circle on a top is an ellipse that is twice as wide as it is tall.
{{#if iso.footprint.square}}
The base of each asset on the ground is a square, {{iso.footprint.w}} on each side. It shows as a diamond that is twice as wide as it is tall.
{{else}}
On the ground, the left side of each asset is {{iso.footprint.w}} long and its right side is {{iso.footprint.d}} long. Its lowest point is the corner between them.
{{/if}}
{{else}}
The top, the left side and the right side of every solid object show. Vertical edges stay vertical. Every edge along the ground goes up or down exactly 1 px for each 2 px across, about 27 degrees from the horizontal.
{{/if}}
{{#if iso.facing}}
The subject is {{iso.facing}}.
{{/if}}
The light comes from the upper left: every top is the lightest, every left side is darker, and every right side is the darkest. This applies to small parts too.
No cast shadow and no ground tile under the art.
