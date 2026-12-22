---
name: Tea Yard v1
description: "Lineless flat isometric sprites for a tea garden game: chunky rounded shapes, clean flat fills with one shade for each side, warm wood, cream, leaf green and maple red. No outlines and no text."
shading: "Flat fills. The top of each object is the lightest, the left side is a middle shade and the right side is the darkest. No gradients."
canvas:
  aspectRatio: 1:1
  backgroundColor: "#FFFFFF"
  layout: sticker-sheet
linework:
  outlineColor: none
  outlineThickness: shapes are separated by flat colour alone, with a lighter top edge
  wobble: none
shapeLanguage:
  - chunky
  - rounded corners
  - simple silhouettes
  - clear top, left and right sides
palette:
  - { name: Paper, hex: "#FFFFFF", usage: background }
  - { name: Cream, hex: "#F3E2C0", usage: fill }
  - { name: Wood, hex: "#C08A5A", usage: fill }
  - { name: Dark Wood, hex: "#7D5238", usage: shade }
  - { name: Leaf, hex: "#7FA65A", usage: fill }
  - { name: Deep Leaf, hex: "#557A42", usage: shade }
  - { name: Maple Red, hex: "#D2573F", usage: fill }
  - { name: Fox Orange, hex: "#E58A3C", usage: fill }
  - { name: Stone, hex: "#A7ADB0", usage: fill }
renderingRules:
  - "no outlines: shapes are separated by colour alone"
  - one flat colour for each side of an object
  - crisp edges, high resolution
  - readable at small sizes
  - isolated presentation with large spacing
bannedTraits: [outlines, dark contour lines, gradients, perspective, vanishing point, cast shadow, ground plane, realism, photo, 3D render, glossy highlights, tiny details, text, labels, watermark, sparkles, particles]
detail:
  readableAtPx: 48
  maxFillColorsPerAsset: 5
  allowTinyDetails: false
---

STYLE LOCK: A warm, cosy tea garden in flat isometric shapes.

PRIMARY GOAL: Cute sprites for a phone game on an isometric grid. All sprites must look like one illustrator drew them.

CORE AESTHETIC: Lineless flat colour. Chunky wooden furniture, rounded plants, simple animals with small dark dot eyes.

EDGES: No outlines. Where two shapes of the same colour meet, one has a lighter or darker flat shade.

COLOR: Cream (#F3E2C0), wood (#C08A5A) with dark wood (#7D5238), leaf (#7FA65A) with deep leaf (#557A42), maple red (#D2573F), fox orange (#E58A3C), stone (#A7ADB0). Pure white is only the background.

SHADING: Three flat shades for each object: light top, middle left side, dark right side.

VIEW AND PROPORTION: 2:1 isometric with parallel lines and no vanishing point. Characters are two or three heads tall.

DETAIL LEVEL: Readable at very small sizes. No small patterns, no text.

COMPOSITION: Every asset is isolated on the plain background, with no ground, no shadow on the ground and no particles around it.
