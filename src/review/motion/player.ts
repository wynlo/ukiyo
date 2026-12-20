import { sceneAt, sceneBounds, timeline, type HandPose, type Mesh, type MotionItem, type MotionScene } from '../../motion/pose.js';

/**
 * The Motion window of the review page. It runs in the browser and draws a
 * multipart target with Phaser, from its finals or from the packed atlas.
 * Each frame is a Rope whose vertices come from `src/motion/pose.ts`.
 */

type Rect = { x: number; y: number; w: number; h: number };
type Art = Record<'view' | 'side', Record<string, string | Rect>>;
/** The answer of `/api/motion`. `image` is the atlas PNG, when the art is rectangles in it. */
export type MotionData = { target: string; from: 'final' | 'atlas'; background: string; gif: string | null; hasAtlas: boolean; scene?: MotionScene; art?: Art; image?: string };

type Rope = { vertices: Float32Array; visible: boolean; updateVertices(): void; setVisible(on: boolean): Rope; setDepth(z: number): Rope; setBlendMode(mode: number): Rope; setAlpha(alpha: number): Rope };
// Phaser is a plain script on the page, and its types are not installed.
declare const Phaser: any;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const query = new URLSearchParams(location.search);

async function main(): Promise<void> {
  const response = await fetch(`/api/motion?${query}`);
  const data = (await response.json()) as MotionData & { error?: string };
  if (!response.ok) return message(data.error ?? response.statusText);
  document.body.style.background = data.background;
  for (const from of ['final', 'atlas'] as const) {
    const button = $<HTMLButtonElement>(`from-${from}`);
    button.classList.toggle('on', data.from === from);
    button.disabled = from === 'atlas' && !data.hasAtlas;
    button.title = button.disabled ? 'Not packed yet. Run ukiyo pack.' : '';
    button.onclick = () => {
      query.set('from', from);
      location.search = query.toString();
    };
  }
  const { scene, art } = data;
  if (!scene || !art) return message('The finals are not complete. Run ukiyo final.');
  if (!document.createElement('canvas').getContext('webgl')) {
    message(data.gif ? 'This browser has no WebGL, so this is the GIF.' : 'This browser has no WebGL.');
    if (data.gif) $('stage').append(Object.assign(new Image(), { src: data.gif }));
    return;
  }
  play(scene, art, data.image);
}

function message(text: string): void {
  $('message').textContent = text;
}

function play(scene: MotionScene, art: Art, image: string | undefined): void {
  const items = timeline(scene);
  const bounds = sceneBounds(scene, items);
  const state = { item: items[0] as MotionItem | undefined, t: 0, playing: true, speed: 1, hand: {} as HandPose };
  if (!items.length) message('This art has no motion.');

  const ropes = new Map<string, { art: Rope; glow?: Rope; columns: number }>();
  let dots: any;
  let draw = () => {};

  const textureOf = (set: string, id: string): [string, string | undefined] => (image ? ['atlas', `${set}/${id}`] : [`${set}/${id}`, undefined]);
  const create = (stage: any) => {
    if (image) for (const set of ['view', 'side'] as const) for (const [id, rect] of Object.entries(art[set]) as [string, Rect][]) stage.textures.get('atlas').add(`${set}/${id}`, 0, rect.x, rect.y, rect.w, rect.h);
    dots = stage.add.graphics().setDepth(1000);
    const ropeOf = (mesh: Mesh): Rope => {
      const rope = stage.add.rope(0, 0, ...textureOf(mesh.set, mesh.id), mesh.columns + 1, mesh.across) as Rope;
      // Builds the arrays now, so that it does not replace the vertices later.
      rope.updateVertices();
      return rope;
    };
    draw = () => {
      const { width, height } = stage.scale;
      const k = Math.min((width * 0.9) / bounds.width, (height * 0.9) / bounds.height);
      const [left, top] = [width / 2 - (bounds.x + bounds.width / 2) * k, height / 2 - (bounds.y + bounds.height / 2) * k];
      const meshes = sceneAt(scene, state.item, state.t, state.hand);
      for (const entry of ropes.values()) {
        entry.art.setVisible(false);
        entry.glow?.setVisible(false);
      }
      dots.clear();
      for (const [z, mesh] of meshes.entries()) {
        const key = `${mesh.set}/${mesh.id}`;
        let entry = ropes.get(key);
        if (!entry) ropes.set(key, (entry = { art: ropeOf(mesh), columns: mesh.columns }));
        if (mesh.glow > 0) entry.glow ??= ropeOf(mesh).setBlendMode(Phaser.BlendModes.ADD);
        for (const rope of [entry.art, ...(mesh.glow > 0 && entry.glow ? [entry.glow] : [])]) {
          for (let i = 0; i < mesh.points.length; i += 2) {
            rope.vertices[i] = mesh.points[i]! * k + left;
            rope.vertices[i + 1] = mesh.points[i + 1]! * k + top;
          }
          rope.setVisible(true).setDepth(z + (rope === entry.glow ? 0.5 : 0));
        }
        entry.glow?.setAlpha(Math.min(1, mesh.glow));
        if ($<HTMLInputElement>('dots').checked) {
          const size = 5 * devicePixelRatio;
          dots.fillStyle(0xffffff).fillCircle(mesh.joint[0] * k + left, mesh.joint[1] * k + top, size);
          dots.lineStyle(size / 2, 0xe0245e).strokeCircle(mesh.joint[0] * k + left, mesh.joint[1] * k + top, size);
        }
      }
    };
    draw();
  };

  const slider = $<HTMLInputElement>('time');
  const showTime = () => {
    slider.value = String(state.t);
    $('clock').textContent = `${Math.round(state.t)} ms`;
  };
  const choose = (item: MotionItem | undefined) => {
    Object.assign(state, { item, t: 0 });
    slider.max = String(item?.ms ?? 0);
    slider.disabled = !item;
    for (const [i, button] of [...$('clips').children].entries()) button.classList.toggle('on', items[i] === item);
    showTime();
  };
  for (const item of [...items, undefined]) {
    const button = Object.assign(document.createElement('button'), { type: 'button', textContent: item?.label ?? 'rest pose' });
    button.onclick = () => choose(item);
    $('clips').append(button);
  }
  const setPlaying = (on: boolean) => {
    state.playing = on;
    $('play').textContent = on ? 'Pause' : 'Play';
  };
  $('play').onclick = () => setPlaying(!state.playing);
  slider.oninput = () => {
    setPlaying(false);
    state.t = Number(slider.value);
    showTime();
  };
  $<HTMLSelectElement>('speed').onchange = (event) => {
    state.speed = Number((event.target as HTMLSelectElement).value);
  };
  const movable = scene.view.parts.filter((part) => !part.face && part.id !== '@base');
  for (const id of [...movable.map((part) => part.id), ...movable.flatMap((part) => (part.bend ? [part.bend.id] : []))]) {
    const row = document.createElement('label');
    const range = Object.assign(document.createElement('input'), { type: 'range', min: '-90', max: '90', value: '0' });
    const value = Object.assign(document.createElement('span'), { textContent: '0°' });
    range.oninput = () => {
      state.hand[id] = Number(range.value);
      value.textContent = `${range.value}°`;
    };
    row.append(id, range, value);
    $('joints').append(row);
  }
  choose(items[0]);

  const stageBox = $('stage');
  const size = () => ({ width: Math.max(1, Math.round(stageBox.clientWidth * devicePixelRatio)), height: Math.max(1, Math.round(stageBox.clientHeight * devicePixelRatio)) });
  const game = new Phaser.Game({
    type: Phaser.WEBGL,
    parent: 'stage',
    ...size(),
    transparent: true,
    banner: false,
    audio: { noAudio: true },
    scale: { mode: Phaser.Scale.NONE, zoom: 1 / devicePixelRatio },
    scene: {
      preload(this: any) {
        if (image) this.load.image('atlas', image);
        else for (const set of ['view', 'side'] as const) for (const [id, url] of Object.entries(art[set])) this.load.image(`${set}/${id}`, url);
      },
      create(this: any) {
        create(this);
      },
      update(_time: number, delta: number) {
        if (state.playing && state.item) {
          state.t = (state.t + delta * state.speed) % state.item.ms;
          showTime();
        }
        draw();
      },
    },
  });
  new ResizeObserver(() => {
    const { width, height } = size();
    game.scale.resize(width, height);
  }).observe(stageBox);
  // For checks: shows one moment of a clip.
  Object.assign(window, {
    motion: {
      game,
      labels: items.map((item) => item.label),
      show: (label: string, t: number) => {
        choose(items.find((item) => item.label === label));
        setPlaying(false);
        state.t = t;
        showTime();
        draw();
      },
    },
  });
}

main().catch((error) => message(String(error)));
