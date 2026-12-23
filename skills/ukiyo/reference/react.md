# Using atlas frames in the DOM (React)

Read the atlas JSON once and crop a frame with `background-position`.

```tsx
type Frame = { frame: { x: number; y: number; w: number; h: number } };
type Atlas = { frames: Record<string, Frame>; meta: { image: string; size: { w: number; h: number }; scale: string } };

export function AtlasSprite({ atlas, url, name, height }: { atlas: Atlas; url: string; name: string; height: number }) {
  const f = atlas.frames[name];
  if (!f) return null;
  const scale = height / f.frame.h;
  return (
    <span
      role="img"
      aria-label={name}
      style={{
        display: 'inline-block',
        width: f.frame.w * scale,
        height,
        backgroundImage: `url(${url})`,
        backgroundPosition: `${-f.frame.x * scale}px ${-f.frame.y * scale}px`,
        backgroundSize: `${atlas.meta.size.w * scale}px ${atlas.meta.size.h * scale}px`,
        backgroundRepeat: 'no-repeat',
      }}
    />
  );
}
```

Or use `atlas.format: "folder"` in `ukiyo.json` to get one PNG per frame and
render them with `<img>`.

## Textures

A `texture` target has its own image, so CSS can repeat it. `scale` is
`meta.scale` in its JSON.

```tsx
<div style={{ backgroundImage: 'url(/assets/atlas/grass.png)', backgroundSize: `${width / scale}px` }} />
```

`width` is the frame's width in the JSON. The frames of a `tileset` work with
`AtlasSprite`. `meta.tileset.frames[mask]` is the frame name for a corner mask.
See [phaser.md](phaser.md#textures-and-tilesets) for how to compute the mask.

## Effects

The data is described in [manifest.md](manifest.md#effects).

- Clips: `meta.animations[name]` is `{ frames, fps, loop, blend }`. Change the
  frame of an `AtlasSprite` on a timer of `1000 / fps` ms. For `blend: "add"`,
  set `mixBlendMode: 'screen'` on the element. On a canvas, set
  `globalCompositeOperation = 'lighter'`.
- Animated textures: `meta.texture.animation` names a row of frames. Step
  `background-position-x` by one tile each `durationMs`:

  ```tsx
  <div style={{ backgroundImage: `url(/assets/atlas/${animation.image})`, backgroundSize: `${(animation.frames * animation.frameWidth) / scale}px ${animation.frameHeight / scale}px`,
    backgroundPositionX: `${(-frame * animation.frameWidth) / scale}px`, width: animation.frameWidth / scale, height: animation.frameHeight / scale }} />
  ```

  A `div` shows one tile this way. For a large area, draw the frame with
  `createPattern` on a canvas.
- Light points: draw a radial gradient at each point of `frame.lights`, with
  `mixBlendMode: 'screen'`. Multiply its opacity by the `lights` of the phase
  in `scene.json`.
- Particles: an emitter of `meta.emitters` has every value in CSS px, ms and
  degrees. Run it on a canvas: each particle has a position, a speed from
  `speed` and `angle`, and `gravity` added each frame.
- Day and night: put `filter` or a `mix-blend-mode: multiply` layer with the
  `tint` of the phase over the scene.
