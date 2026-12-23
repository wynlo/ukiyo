REFERENCE IMAGES:
{{#if input}}
Image 1 is the image to edit. {{#if part}}The other attached images are references. Take only the part to add from image {{part}}. Do not copy the subjects of the other references into the new image.{{else if character}}The other attached images are references. Copy the character only from image {{character}}. Do not copy the subjects of the other references into the new image.{{else}}The other attached images are references only. Do not copy their subjects into the new image.{{/if}}
{{else}}
{{#if character}}The attached images are references. Draw the character of image {{character}}. Do not copy the subjects of the other references into the new image.{{else}}The attached images are references only. Do not copy their subjects into the new image.{{/if}}
{{/if}}
{{#each refs}}
{{#if guide}}
- Image {{n}} is a guide for the view, made of plain grey shapes. Match the direction of its edges and its ratio of width, depth and height. Every part of the new art, down to the smallest, has the same three edge directions as the guide. Do not draw its shapes, its lines or its colours.
{{/if}}
{{#if character}}
- Image {{n}} ({{name}}) is the approved character. Draw this exact character: the same head and body shape, the same body width and height, the same proportions between head, body and limbs, the same face, clothes, colours and edge treatment. Do not redesign it.
{{/if}}
{{#if part}}
- Image {{n}} ({{name}}) shows the finished character. Use it only to see the place, pose, size and colours of the one part to add. Do not copy its head, its body or its body colours.
{{/if}}
{{#if style}}
- Image {{n}} ({{name}}) is a style reference. Match its palette, edge treatment, shading and level of detail.{{#if otherView}} Its view can be different: do not copy its camera angle.{{/if}}
{{/if}}
{{#if proportions}}
- Image {{n}} ({{name}}): match the proportions and framing of this asset{{#if framing}}. It sits in {{framing}}{{/if}}. Match its palette, edge treatment and level of detail too.
{{/if}}
{{#if family}}
- Image {{n}} ({{name}}): draw the new art in the same family as this asset: same palette, shape language and level of detail{{#if framing}}. It sits in {{framing}}{{/if}}.
{{/if}}
{{/each}}
{{#if own}}
The new art: {{own}}. Keep its size relative to the references in the same ratio as their sizes in the game.
{{/if}}
