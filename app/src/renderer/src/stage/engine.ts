import Phaser from 'phaser';
import type { StageData } from '@core/bridge/snapshot';
import type { LightPoint } from '@core/ops/lights';
import { sceneAt, sceneBounds, timeline, type Mesh, type MotionItem, type MotionView } from '@core/motion/pose';
import { fileUrl } from '../lib/api';

export type Overlays = { bounds: boolean; joints: boolean; anchor: boolean; onion: boolean; lights: boolean };

export type StageState = {
  mode: StageData['mode'] | 'map';
  playing: boolean;
  speed: number;
  /** The clip that plays. -1: every clip in order. */
  item: number;
  /** Clip names of a rig, or frame names. */
  labels: string[];
  /** The clip or frame that shows now. */
  current: number;
  timeMs: number;
  totalMs: number;
  /** CSS px for one art px. */
  zoom: number;
  fit: boolean;
  /** True when the art has an animation. */
  moves: boolean;
  /** The number of light points of what shows. */
  lights: number;
};

type Box = { x: number; y: number; width: number; height: number };

const ZOOMS = [0.125, 0.25, 0.5, 1, 2, 3, 4, 6, 8];
/** The frame rate of a strip that sets no `fps`, the same as `motion.gif`. */
const FPS = 6;
/** The corners of the map that the model drew (`LAYOUT` in `src/ops/tileset.ts`). Each of the 16 tiles is in it once. */
const LAYOUT = [
  [0, 0, 0, 1],
  [0, 0, 1, 0],
  [1, 0, 1, 1],
  [0, 1, 1, 1],
];
const MAP_CELLS = 8;
/** The texture of one light: white in the centre, clear at the edge. */
const GLOW = 'stage/glow';
/** The glow of a light point is this many times as wide as the lit region. */
const GLOW_SPREAD = 2.5;
/** The alpha of a glow at full intensity. More than this hides the art under the light. */
const GLOW_ALPHA = 0.6;

/** The strength of a light at `ms`, as a multiple of its `intensity`. The same formula as the Phaser reference of the skill. */
function flickerAt(flicker: LightPoint['flicker'], ms: number, seed: number): number {
  if (!flicker || flicker.kind === 'steady' || flicker.periodMs <= 0) return 1;
  const t = ((ms + seed * 137) % flicker.periodMs) / flicker.periodMs;
  const wave = flicker.kind === 'pulse' ? Math.sin(t * Math.PI * 2) : Math.sin(t * Math.PI * 2) * 0.6 + Math.sin(t * Math.PI * 6 + seed) * 0.4;
  return 1 + wave * flicker.amount;
}

/** The Phaser game of the Stage. It draws one target with the placement data that `motion.gif` uses. */
export class StageEngine {
  private game: Phaser.Game;
  private scene!: Phaser.Scene;
  private ready: Promise<void>;
  private data?: StageData;
  private generation = 0;
  private dead = false;
  private awake = true;
  private keys: string[] = [];
  private objects: Phaser.GameObjects.GameObject[] = [];
  private ropes = new Map<string, { main: Phaser.GameObjects.Rope; glow: Phaser.GameObjects.Rope }>();
  private images: Phaser.GameObjects.Image[] = [];
  private glows: Phaser.GameObjects.Image[] = [];
  private meshes: Mesh[] = [];
  /** Time for the flicker of the lights. It runs when the art is paused too. */
  private clock = 0;
  private cells: Phaser.GameObjects.Image[][] = [];
  private corners: number[][] = [];
  private tile = { width: 1, height: 1 };
  private overlay?: Phaser.GameObjects.Graphics;
  private items: MotionItem[] = [];
  private bounds: Box = { x: 0, y: 0, width: 1, height: 1 };
  private mode: StageState['mode'] = 'frames';
  private t = 0;
  private playing = true;
  private speed = 1;
  private item = -1;
  private frame = 0;
  private zoom: number | null = null;
  private overlays: Overlays = { bounds: false, joints: false, anchor: false, onion: false, lights: true };
  private size = { width: 1, height: 1 };
  private sinceEmit = 0;

  constructor(
    parent: HTMLElement,
    private onState: (state: StageState) => void,
    private onError: (message: string) => void,
  ) {
    const engine = this;
    let done!: () => void;
    this.ready = new Promise((resolve) => (done = resolve));
    class Main extends Phaser.Scene {
      create() {
        engine.scene = this;
        const size = 128;
        const glow = this.textures.createCanvas(GLOW, size, size)!;
        const fade = glow.context.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
        fade.addColorStop(0, 'rgba(255,255,255,1)');
        fade.addColorStop(0.35, 'rgba(255,255,255,0.45)');
        fade.addColorStop(1, 'rgba(255,255,255,0)');
        glow.context.fillStyle = fade;
        glow.context.fillRect(0, 0, size, size);
        glow.refresh();
        this.input.on('pointerdown', (pointer: Phaser.Input.Pointer) => engine.paint(pointer.worldX, pointer.worldY));
        done();
      }
      update(_time: number, delta: number) {
        engine.tick(delta);
      }
    }
    const ratio = window.devicePixelRatio || 1;
    this.size = { width: Math.max(1, parent.clientWidth), height: Math.max(1, parent.clientHeight) };
    this.game = new Phaser.Game({
      type: Phaser.WEBGL,
      parent,
      transparent: true,
      width: this.size.width * ratio,
      height: this.size.height * ratio,
      // The canvas has one px for each screen px. Its CSS size is the size of the box.
      scale: { mode: Phaser.Scale.NONE, zoom: 1 / ratio },
      audio: { noAudio: true },
      banner: false,
      input: { keyboard: false },
      render: { antialias: true },
      scene: Main,
    });
  }

  destroy(): void {
    this.dead = true;
    this.generation += 1;
    this.game.destroy(true);
    // Phaser destroys the game in its next step. A loop that sleeps has no next step, so start it.
    if (this.game.isBooted && !this.game.loop.running) this.game.loop.wake();
  }

  /** Stops or starts the frame loop. A Stage that is not shown stays loaded but draws nothing. */
  setAwake(awake: boolean): void {
    this.awake = awake;
    void this.ready.then(() => {
      if (this.dead) return;
      if (this.awake) this.game.loop.wake();
      else this.game.loop.sleep();
    });
  }

  resize(width: number, height: number): void {
    if (this.dead || width < 1 || height < 1) return;
    this.size = { width, height };
    const ratio = window.devicePixelRatio || 1;
    this.game.scale.resize(width * ratio, height * ratio);
    this.layout();
  }

  /** Loads the art of a target and shows it. */
  async load(data: StageData): Promise<void> {
    const generation = ++this.generation;
    await this.ready;
    const need = new Map<string, string>();
    for (const set of ['view', 'side'] as const) for (const [id, file] of Object.entries(data.rig?.art[set] ?? {})) need.set(`${set}/${id}`, file);
    for (const frame of data.frames) need.set(`frame/${frame.name}`, frame.file);
    const loaded = await Promise.all(
      [...need].map(async ([key, file]) => {
        const image = new Image();
        // WebGL can read the pixels of the image only when the response has the CORS header.
        image.crossOrigin = 'anonymous';
        image.src = fileUrl(file, data.at);
        await image.decode();
        return [key, image] as const;
      }),
    );
    if (this.dead || generation !== this.generation) return;
    this.clear();
    this.data = data;
    for (const [key, image] of loaded) {
      const name = `g${generation}/${key}`;
      this.scene.textures.addImage(name, image);
      this.keys.push(name);
    }
    const key = (name: string) => `g${generation}/${name}`;
    this.t = 0;
    this.frame = 0;
    this.item = -1;
    this.playing = true;
    this.overlay = this.scene.add.graphics().setDepth(100000);
    this.objects.push(this.overlay);
    const tiles = data.mode === 'tiles' && data.compose === 'tileset' && data.view !== 'isometric' && LAYOUT.flat().every((_, mask) => need.has(`frame/${String(mask).padStart(2, '0')}`));
    if (data.mode === 'rig' && data.rig) this.buildRig(key);
    else if (tiles) this.buildMap(key);
    else if (data.mode === 'tiles' && data.compose === 'texture' && data.frames[0]) this.buildTexture(key(`frame/${data.frames[0].name}`));
    else this.buildFrames(key);
    const most = Math.max(data.lights?.length ?? 0, ...data.frames.map((frame) => frame.lights?.length ?? 0));
    for (let i = 0; i < most; i += 1) {
      // SCREEN, not ADD: the ADD of Phaser makes the clear corners of one glow darken the glow under them on a transparent canvas.
      const glow = this.scene.add.image(0, 0, GLOW).setBlendMode(Phaser.BlendModes.SCREEN).setDepth(90000).setVisible(false);
      this.glows.push(glow);
      this.objects.push(glow);
    }
    this.layout();
    this.draw();
    this.emit();
  }

  // ---- controls ----

  setPlaying(playing: boolean): void {
    this.playing = playing;
    this.emit();
  }
  setSpeed(speed: number): void {
    this.speed = speed;
    this.emit();
  }
  /** A clip of a rig (-1: all of them), or a frame. */
  select(index: number): void {
    if (this.mode === 'rig') {
      this.item = index;
      this.t = 0;
    } else {
      this.showFrame(index);
      return;
    }
    this.draw();
    this.emit();
  }
  showFrame(frame: number | string): void {
    const index = typeof frame === 'string' ? (this.data?.frames.findIndex((f) => f.name === frame) ?? -1) : frame;
    if (this.mode !== 'frames' || index < 0 || index >= this.images.length) return;
    this.frame = index;
    this.t = (index * 1000) / FPS;
    this.playing = false;
    this.draw();
    this.emit();
  }
  /** `share` of the length of what plays, 0 to 1. */
  seek(share: number): void {
    this.t = Math.max(0, Math.min(0.9999, share)) * this.total();
    this.draw();
    this.emit();
  }
  /** One frame of a strip, or 50 ms of a rig. */
  step(direction: 1 | -1): void {
    this.playing = false;
    const total = this.total();
    const by = this.mode === 'rig' ? 50 : 1000 / FPS;
    if (total > 0) this.t = (((this.t + direction * by) % total) + total) % total;
    this.draw();
    this.emit();
  }
  setOverlays(overlays: Overlays): void {
    this.overlays = overlays;
    if (this.data) this.draw();
  }
  /** `null`: the size that fits the box. */
  setZoom(zoom: number | null): void {
    this.zoom = zoom;
    this.layout();
    this.emit();
  }
  zoomBy(direction: 1 | -1): void {
    const now = this.zoom ?? this.fitZoom();
    const next = direction > 0 ? ZOOMS.find((z) => z > now + 1e-6) : [...ZOOMS].reverse().find((z) => z < now - 1e-6);
    if (next) this.setZoom(next);
  }

  // ---- scenes ----

  private buildRig(key: (name: string) => string): void {
    const { scene: rig } = this.data!.rig!;
    this.mode = 'rig';
    this.items = timeline(rig);
    this.bounds = sceneBounds(rig, this.items);
    let depth = 0;
    for (const set of ['view', 'side'] as const) {
      for (const part of (set === 'view' ? rig.view : rig.side)?.parts ?? []) {
        const name = key(`${set}/${part.id}`);
        if (!this.scene.textures.exists(name)) continue;
        // A part is a strip of triangles. A part that bends has more columns.
        const count = (part.bend ? 48 : 1) + 1;
        const points = Array.from({ length: count }, (_, i) => new Phaser.Math.Vector2(i, 0));
        const main = this.scene.add.rope(0, 0, name, undefined, points);
        const glow = this.scene.add.rope(0, 0, name, undefined, points).setBlendMode(Phaser.BlendModes.ADD).setVisible(false);
        // Phaser computes the vertices of a new rope from its points at the first render. The Stage sets the vertices itself, so clear the dirty flag.
        main.dirty = false;
        glow.dirty = false;
        main.setDepth((depth += 2));
        this.ropes.set(`${set}/${part.id}`, { main, glow });
        this.objects.push(main, glow);
      }
    }
  }

  private buildFrames(key: (name: string) => string): void {
    this.mode = 'frames';
    let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const frame of this.data!.frames) {
      // Every frame has its pivot on one point, as in the game.
      const image = this.scene.add.image(0, 0, key(`frame/${frame.name}`)).setOrigin(frame.anchor.x, frame.anchor.y).setVisible(false);
      this.images.push(image);
      this.objects.push(image);
      x0 = Math.min(x0, -frame.anchor.x * image.width);
      x1 = Math.max(x1, (1 - frame.anchor.x) * image.width);
      y0 = Math.min(y0, -frame.anchor.y * image.height);
      y1 = Math.max(y1, (1 - frame.anchor.y) * image.height);
    }
    this.bounds = this.images.length ? { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } : { x: 0, y: 0, width: 1, height: 1 };
    this.playing = Boolean(this.data!.animated);
  }

  private buildTexture(name: string): void {
    this.mode = 'tiles';
    const source = this.scene.textures.get(name).getSourceImage();
    const [width, height] = [source.width * 4, source.height * 4];
    const plane = this.scene.add.tileSprite(0, 0, width, height, name).setOrigin(0, 0);
    this.objects.push(plane);
    this.tile = { width: source.width, height: source.height };
    this.bounds = { x: 0, y: 0, width, height };
  }

  private buildMap(key: (name: string) => string): void {
    this.mode = 'map';
    const first = this.scene.textures.get(key('frame/00')).getSourceImage();
    this.tile = { width: first.width, height: first.height };
    this.corners = Array.from({ length: MAP_CELLS + 1 }, (_, row) => Array.from({ length: MAP_CELLS + 1 }, (_, column) => LAYOUT[row % 4]![column % 4]!));
    this.cells = Array.from({ length: MAP_CELLS }, (_, row) =>
      Array.from({ length: MAP_CELLS }, (_, column) => {
        const image = this.scene.add.image(column * first.width, row * first.height, key('frame/00')).setOrigin(0, 0);
        this.objects.push(image);
        return image;
      }),
    );
    this.bounds = { x: 0, y: 0, width: MAP_CELLS * first.width, height: MAP_CELLS * first.height };
    this.mapKey = key;
  }
  private mapKey: (name: string) => string = (name) => name;

  /** A click on the map changes the nearest corner between the two materials. */
  private paint(x: number, y: number): void {
    if (this.mode !== 'map') return;
    const [column, row] = [Math.round(x / this.tile.width), Math.round(y / this.tile.height)];
    if (row < 0 || column < 0 || row > MAP_CELLS || column > MAP_CELLS) return;
    this.corners[row]![column] = this.corners[row]![column] ? 0 : 1;
    this.draw();
  }

  private clear(): void {
    for (const object of this.objects) object.destroy();
    for (const key of this.keys) if (this.scene.textures.exists(key)) this.scene.textures.remove(key);
    this.objects = [];
    this.keys = [];
    this.images = [];
    this.glows = [];
    this.meshes = [];
    this.cells = [];
    this.ropes.clear();
    this.items = [];
    this.overlay = undefined;
  }

  // ---- time ----

  private total(): number {
    if (this.mode === 'rig') return this.item >= 0 ? (this.items[this.item]?.ms ?? 0) : this.items.reduce((sum, item) => sum + item.ms, 0);
    if (this.mode === 'frames') return (this.images.length * 1000) / FPS;
    return 0;
  }

  /** The clip that shows at the current time, and the time in it. */
  private playhead(): { index: number; at: number } {
    if (this.item >= 0) return { index: this.item, at: this.t };
    let at = this.t;
    for (let index = 0; index < this.items.length; index += 1) {
      if (at < this.items[index]!.ms) return { index, at };
      at -= this.items[index]!.ms;
    }
    return { index: this.items.length ? 0 : -1, at: 0 };
  }

  private tick(delta: number): void {
    if (!this.data) return;
    const total = this.total();
    this.clock += delta;
    const moves = this.playing && total > 0;
    if (moves) this.t = (this.t + delta * this.speed) % total;
    // A light that changes with time needs a new picture for each frame.
    if (moves || (this.overlays.lights && this.lights().some((light) => light.flicker && light.flicker.kind !== 'steady'))) this.draw();
    this.sinceEmit += delta;
    if (this.playing && this.sinceEmit > 120) this.emit();
  }

  private layout(): void {
    if (!this.scene) return;
    const camera = this.scene.cameras.main;
    const ratio = window.devicePixelRatio || 1;
    camera.setSize(this.size.width * ratio, this.size.height * ratio);
    camera.setZoom((this.zoom ?? this.fitZoom()) * ratio);
    camera.centerOn(this.bounds.x + this.bounds.width / 2, this.bounds.y + this.bounds.height / 2);
  }

  /** The largest zoom step that shows all of the art, at most 2. */
  private fitZoom(): number {
    const room = Math.min((this.size.width - 48) / this.bounds.width, (this.size.height - 48) / this.bounds.height);
    return [...ZOOMS].reverse().find((z) => z <= Math.min(2, room)) ?? ZOOMS[0]!;
  }

  // ---- drawing ----

  private draw(): void {
    const pen = this.overlay;
    if (!pen || !this.data) return;
    pen.clear();
    const px = 1 / (this.zoom ?? this.fitZoom());
    if (this.mode === 'rig') this.drawRig(pen, px);
    else if (this.mode === 'frames') this.drawFrames(pen, px);
    else if (this.mode === 'map') this.drawMap(pen, px);
    else if (this.overlays.bounds) {
      // The joins of the texture.
      pen.lineStyle(px, 0xff4d6d, 0.9);
      for (let i = 1; i < 4; i += 1) {
        pen.lineBetween(i * this.tile.width, 0, i * this.tile.width, this.bounds.height);
        pen.lineBetween(0, i * this.tile.height, this.bounds.width, i * this.tile.height);
      }
    }
    this.drawLights(pen, px);
  }

  /** The light points of what shows: of the split, or of the current frame. */
  private lights(): LightPoint[] {
    if (this.mode === 'rig') return this.data?.lights ?? [];
    return this.mode === 'frames' ? (this.data?.frames[this.frame]?.lights ?? []) : [];
  }

  /** Where a light point is on the Stage. Nothing when its part does not show. */
  private lightAt(light: LightPoint): [number, number] | undefined {
    if (this.mode === 'rig') {
      const view = this.data!.rig!.scene.view;
      // A light with no piece is on the art under the pieces.
      const mesh = this.meshes.find((m) => m.set === 'view' && m.part === (light.piece ?? view.root)) ?? this.meshes.find((m) => m.set === 'view' && m.part === view.root);
      const art = mesh && view.parts.find((part) => part.id === mesh.id);
      return mesh && art ? inQuad(mesh, (light.x - art.x) / art.width, (light.y - art.y) / art.height) : undefined;
    }
    const image = this.images[this.frame];
    return image ? [light.x - image.originX * image.width, light.y - image.originY * image.height] : undefined;
  }

  /** One glow for each light point. `Bounds` adds a ring of the size of the lit region. */
  private drawLights(pen: Phaser.GameObjects.Graphics, px: number): void {
    const lights = this.overlays.lights ? this.lights() : [];
    this.glows.forEach((glow, i) => {
      const light = lights[i];
      const at = light && this.lightAt(light);
      glow.setVisible(Boolean(at));
      if (!light || !at) return;
      const size = Math.max(6, light.radius) * 2 * GLOW_SPREAD;
      glow.setPosition(at[0], at[1]).setDisplaySize(size, size).setTint(Phaser.Display.Color.HexStringToColor(light.color).color);
      glow.setAlpha(Math.max(0, Math.min(1, light.intensity * flickerAt(light.flicker, this.clock, i))) * GLOW_ALPHA);
      if (this.overlays.bounds) {
        pen.lineStyle(3 * px, 0x17181c, 0.9).strokeCircle(at[0], at[1], Math.max(4 * px, light.radius));
        pen.lineStyle(1.5 * px, 0xffd400, 1).strokeCircle(at[0], at[1], Math.max(4 * px, light.radius));
        pen.fillStyle(0xffd400, 1).fillCircle(at[0], at[1], 2 * px);
      }
    });
  }

  private drawRig(pen: Phaser.GameObjects.Graphics, px: number): void {
    const rig = this.data!.rig!.scene;
    const { index, at } = this.playhead();
    const meshes = sceneAt(rig, this.items[index], at);
    this.meshes = meshes;
    const shown = new Set<string>();
    meshes.forEach((mesh, order) => {
      const name = `${mesh.set}/${mesh.id}`;
      const rope = this.ropes.get(name);
      if (!rope) return;
      shown.add(name);
      for (const [target, alpha] of [[rope.main, 1], [rope.glow, Math.min(1, mesh.glow)]] as const) {
        if (target.vertices.length !== mesh.points.length) {
          this.onError(`The part ${mesh.id} has ${mesh.points.length / 2} points, and the Stage made ${target.vertices.length / 2}.`);
          return;
        }
        target.vertices.set(mesh.points);
        for (let i = 0; i <= mesh.columns; i += 1) {
          const along = i / mesh.columns;
          // The points come in pairs: top and bottom of a column, or right and left of a row.
          target.uv.set(mesh.across ? [along, 0, along, 1] : [1, along, 0, along], i * 4);
        }
        target.setDepth(order * 2 + (target === rope.glow ? 1 : 0));
        target.setVisible(alpha > 0.01);
        target.setAlpha(alpha);
      }
    });
    for (const [name, rope] of this.ropes) {
      if (!shown.has(name)) {
        rope.main.setVisible(false);
        rope.glow.setVisible(false);
      }
    }
    for (const mesh of meshes) {
      const view: MotionView | undefined = mesh.set === 'view' ? rig.view : rig.side;
      if (this.overlays.bounds) {
        pen.lineStyle(px, 0x4f6bed, 0.95);
        pen.strokePoints(outline(mesh), true);
      }
      const part = view?.parts.find((p) => p.id === mesh.part);
      const art = view?.parts.find((p) => p.id === mesh.id);
      if (this.overlays.joints && part && art) {
        const [x, y] = inQuad(mesh, part.joint.x / art.width, part.joint.y / art.height);
        pen.fillStyle(0x0f1012, 1).fillCircle(x, y, 4.5 * px);
        pen.fillStyle(part.id === view?.root ? 0xe0a33a : 0x7c91f5, 1).fillCircle(x, y, 3 * px);
      }
    }
    if (this.overlays.anchor) cross(pen, 0, 0, px, this.bounds);
  }

  private drawFrames(pen: Phaser.GameObjects.Graphics, px: number): void {
    const count = this.images.length;
    if (!count) return;
    if (this.data!.animated) this.frame = Math.min(count - 1, Math.floor((this.t * (this.data!.fps ?? FPS)) / 1000));
    this.images.forEach((image, i) => {
      const before = this.overlays.onion && this.data!.animated && i === (this.frame + count - 1) % count && count > 1;
      image.setVisible(i === this.frame || before);
      image.setAlpha(i === this.frame ? 1 : 0.3);
      image.setDepth(i === this.frame ? 2 : 1);
    });
    const image = this.images[this.frame]!;
    if (this.overlays.bounds) {
      pen.lineStyle(px, 0x4f6bed, 0.95);
      pen.strokeRect(-image.originX * image.width, -image.originY * image.height, image.width, image.height);
    }
    if (this.overlays.anchor) cross(pen, 0, 0, px, this.bounds);
  }

  private drawMap(pen: Phaser.GameObjects.Graphics, px: number): void {
    this.cells.forEach((row, r) =>
      row.forEach((image, c) => {
        // The four corners of a cell give the tile: 1, 2, 4 and 8 for top left, top right, bottom left and bottom right.
        const mask = this.corners[r]![c]! + this.corners[r]![c + 1]! * 2 + this.corners[r + 1]![c]! * 4 + this.corners[r + 1]![c + 1]! * 8;
        image.setTexture(this.mapKey(`frame/${String(mask).padStart(2, '0')}`));
      }),
    );
    if (this.overlays.bounds) {
      pen.lineStyle(px, 0xff4d6d, 0.8);
      for (let i = 0; i <= MAP_CELLS; i += 1) {
        pen.lineBetween(i * this.tile.width, 0, i * this.tile.width, this.bounds.height);
        pen.lineBetween(0, i * this.tile.height, this.bounds.width, i * this.tile.height);
      }
    }
    if (this.overlays.joints) {
      this.corners.forEach((row, r) => row.forEach((set, c) => pen.fillStyle(set ? 0xe0a33a : 0x17181c, 0.9).fillCircle(c * this.tile.width, r * this.tile.height, 4 * px)));
    }
  }

  private emit(): void {
    this.sinceEmit = 0;
    if (!this.data || this.dead) return;
    const rig = this.mode === 'rig';
    this.onState({
      mode: this.mode,
      playing: this.playing,
      speed: this.speed,
      item: this.item,
      labels: rig ? this.items.map((item) => item.label) : this.mode === 'frames' ? this.data.frames.map((frame) => frame.name) : [],
      current: rig ? this.playhead().index : this.frame,
      timeMs: this.t,
      totalMs: this.total(),
      zoom: this.zoom ?? this.fitZoom(),
      fit: this.zoom === null,
      moves: rig ? this.items.length > 0 : this.mode === 'frames' && Boolean(this.data.animated) && this.images.length > 1,
      lights: this.lights().length,
    });
  }
}

/** The corners of a mesh in order around it. */
function outline(mesh: Mesh): Phaser.Math.Vector2[] {
  const first: Phaser.Math.Vector2[] = [];
  const second: Phaser.Math.Vector2[] = [];
  for (let i = 0; i <= mesh.columns; i += 1) {
    first.push(new Phaser.Math.Vector2(mesh.points[i * 4]!, mesh.points[i * 4 + 1]!));
    second.unshift(new Phaser.Math.Vector2(mesh.points[i * 4 + 2]!, mesh.points[i * 4 + 3]!));
  }
  return [...first, ...second];
}

/** A point of the frame of a mesh, as shares of its width and height. Exact for a part that does not bend. */
function inQuad(mesh: Mesh, u: number, v: number): [number, number] {
  const p = mesh.points;
  const n = mesh.columns * 4;
  const at = (i: number): [number, number] => [p[i]!, p[i + 1]!];
  // Top left, bottom left, top right, bottom right.
  const [a, b, c, d] = mesh.across ? [at(0), at(2), at(n), at(n + 2)] : [at(2), at(n + 2), at(0), at(n)];
  const mix = (i: 0 | 1) => (a[i] * (1 - u) + c[i] * u) * (1 - v) + (b[i] * (1 - u) + d[i] * u) * v;
  return [mix(0), mix(1)];
}

/** Draws the pivot of the art and the ground line through it. */
function cross(pen: Phaser.GameObjects.Graphics, x: number, y: number, px: number, bounds: Box): void {
  pen.lineStyle(px, 0xe0a33a, 0.7);
  pen.lineBetween(bounds.x - 24 * px, y, bounds.x + bounds.width + 24 * px, y);
  pen.lineStyle(2 * px, 0xe0a33a, 1);
  pen.lineBetween(x - 7 * px, y, x + 7 * px, y);
  pen.lineBetween(x, y - 7 * px, x, y + 7 * px);
}
