import { ClipboardCopy, Download, Film, Maximize, Pause, Play, SkipBack, SkipForward, ZoomIn, ZoomOut } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { StageData } from '@core/bridge/snapshot';
import { cx, Hint, IconButton } from '../components/ui';
import { call, errorText } from '../lib/api';
import type { Overlays, StageEngine, StageState } from './engine';
import { useActive } from '../lib/active';

type Background = 'style' | 'checker' | 'dark' | 'light' | 'chroma';
const BACKGROUNDS: { id: Background; label: string }[] = [
  { id: 'style', label: 'Style background' },
  { id: 'checker', label: 'Checker' },
  { id: 'dark', label: 'Dark' },
  { id: 'light', label: 'Light' },
  { id: 'chroma', label: 'Key colour' },
];
const SPEEDS = [0.25, 0.5, 1, 2];
/** A Stage that was hidden for this time releases its Phaser game, its WebGL context and its textures. */
const RELEASE_MS = 60_000;

function Toggle({ on, onChange, hint, children }: { on: boolean; onChange: (on: boolean) => void; hint: string; children: ReactNode }) {
  return (
    <Hint text={hint}>
      <button type="button" aria-pressed={on} onClick={() => onChange(!on)} className={cx('no-drag h-6 rounded-md px-2 text-[11.5px] font-medium', on ? 'bg-accent text-white' : 'bg-raised text-muted hover:text-text')}>
        {children}
      </button>
    </Hint>
  );
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/**
 * One target in a Phaser scene. `version` changes when the art does. `frame` selects an asset.
 * `keys`: Space, the arrow keys and + - control the Stage.
 * `moving`: show the split of the asset in place of the asset, when it has one.
 */
export function Stage({ config, target, version, frame, keys = false, moving = false }: { config: string; target: string; version?: number | string; frame?: string; keys?: boolean; moving?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const engine = useRef<StageEngine | null>(null);
  const [state, setState] = useState<StageState>();
  const [data, setData] = useState<StageData>();
  const [error, setError] = useState<string>();
  const [background, setBackground] = useState<Background>(() => (localStorage.getItem('stage.background') as Background | null) ?? 'style');
  const [overlays, setOverlays] = useState<Overlays>({ bounds: false, joints: false, anchor: false, onion: false, lights: true });
  // The split that shows in place of an asset of `target`. `split: null`: the user went back to the art.
  const [over, setOver] = useState<{ target: string; asset: string; split: string | null }>();
  const split = over?.target === target ? over.split : null;
  const shown = split ?? target;
  const [exported, setExported] = useState<{ text: string; failed?: boolean }>();
  const [exporting, setExporting] = useState(false);

  // The Stage of a view that is not shown draws no frames. After RELEASE_MS it has no engine.
  const active = useActive();
  const [held, setHeld] = useState(active);
  useEffect(() => {
    if (active) return setHeld(true);
    const timer = setTimeout(() => setHeld(false), RELEASE_MS);
    return () => clearTimeout(timer);
  }, [active]);

  // Counts the engines made. The effects that need an engine run again for a new one.
  const [made, setMade] = useState(0);
  useEffect(() => {
    if (!held) return undefined;
    const el = box.current!;
    let live = true;
    let current: StageEngine | null = null;
    const observer = new ResizeObserver(() => current?.resize(el.clientWidth, el.clientHeight));
    // Phaser is a separate chunk. It loads when the first Stage shows.
    void import('./engine').then(({ StageEngine }) => {
      if (!live) return;
      current = new StageEngine(el, setState, setError);
      engine.current = current;
      observer.observe(el);
      setMade((n) => n + 1);
    });
    return () => {
      live = false;
      observer.disconnect();
      current?.destroy();
      engine.current = null;
    };
  }, [held]);

  useEffect(() => engine.current?.setAwake(active), [active, made]);

  useEffect(() => {
    if (!engine.current) return undefined;
    let live = true;
    setError(undefined);
    setExported(undefined);
    call<StageData>('target.scene', { config, target: shown })
      .then((found) => {
        if (!live) return undefined;
        const first = moving && over?.target !== target ? (found.frames.find((each) => each.name === frame) ?? found.frames[0]) : undefined;
        if (first?.split) {
          setOver({ target, asset: first.name, split: first.split });
          return undefined;
        }
        setData(found);
        // A new engine starts at the first frame, and the effect for `frame` does not run again for the same art.
        return engine.current?.load(found).then(() => void (live && frame && engine.current?.showFrame(frame)));
      })
      .catch((failure) => live && setError(errorText(failure)));
    return () => void (live = false);
  }, [config, shown, version, made]);

  useEffect(() => engine.current?.setOverlays(overlays), [overlays, data]);
  useEffect(() => {
    if (frame && state?.mode === 'frames') engine.current?.showFrame(frame);
  }, [frame, data?.at, state?.mode]);
  useEffect(() => localStorage.setItem('stage.background', background), [background]);

  useEffect(() => {
    if (!keys) return undefined;
    const onKey = (event: KeyboardEvent) => {
      const typing = event.target instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName);
      if (typing || event.metaKey || event.ctrlKey) return;
      const run: Record<string, () => void> = {
        ' ': () => engine.current?.setPlaying(!state?.playing),
        ArrowRight: () => engine.current?.step(1),
        ArrowLeft: () => engine.current?.step(-1),
        '+': () => engine.current?.zoomBy(1),
        '=': () => engine.current?.zoomBy(1),
        '-': () => engine.current?.zoomBy(-1),
        '0': () => engine.current?.setZoom(null),
      };
      const action = run[event.key];
      if (action) {
        event.preventDefault();
        action();
      }
    };
    if (!active) return undefined;
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [keys, state?.playing, active]);

  const checker = 'repeating-conic-gradient(#2a2d34 0 25%, #1f2126 0 50%) 0 0 / 20px 20px';
  const fill = background === 'checker' ? checker : background === 'dark' ? '#0f1012' : background === 'light' ? '#e3e3e6' : background === 'chroma' ? (data?.chroma ?? '#00ff00') : (data?.background ?? '#17181c');
  const empty = data && !data.rig && data.frames.length === 0;
  const rig = state?.mode === 'rig';
  const map = state?.mode === 'map';
  // The wind and light effects of what shows, and the other view of the asset.
  const current = !split && state?.mode === 'frames' ? data?.frames[state.current] : undefined;
  const points = (n: number) => `${n} point${n === 1 ? '' : 's'}`;
  const effects: { text: string; asset: string; to?: string | null } | undefined = split
    ? { text: `${over!.asset} as the split ${split}${state?.lights ? `. Light: ${points(state.lights)}` : ''}`, asset: over!.asset, to: null }
    : current && (current.effects || current.lights || current.split)
      ? {
          text: `Wind: ${current.effects && current.effects.wind !== 'none' ? current.effects.wind.join(', ') : 'none'}. Light: ${current.lights ? points(current.lights.length) : 'none'}`,
          asset: current.name,
          ...(current.split ? { to: current.split } : {}),
        }
      : undefined;
  const exportable = Boolean(state && data && !empty && !error && (rig || state.mode === 'frames'));
  // The checker shows alpha. A PNG of one frame then keeps its alpha, and other exports get the style background.
  const exportFill = background === 'checker' ? undefined : fill;

  const exportAs = (format: 'png' | 'gif', to: 'file' | 'clipboard') => {
    if (!state || exporting) return;
    setExporting(true);
    setExported(undefined);
    const params = {
      config,
      target: shown,
      format,
      to,
      ...(exportFill ? { background: exportFill } : {}),
      ...(rig ? { ...(state.item >= 0 ? { clip: state.item } : {}), ms: Math.round(state.timeMs) } : { frame: state.labels[state.current] ?? data?.frames[0]?.name }),
    };
    call<{ name: string; width: number; height: number; file: string | null } | null>('app.exportStage', params)
      .then((made) => made && setExported({ text: `${made.file ? 'Saved' : 'Copied'} ${made.name}, ${made.width} x ${made.height} px` }))
      .catch((failure) => setExported({ text: errorText(failure), failed: true }))
      .finally(() => setExporting(false));
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="relative min-h-0 flex-1 overflow-hidden" style={{ background: fill }}>
        <div ref={box} className="absolute inset-0" />
        {(error || empty) && (
          <div className="absolute inset-0 flex items-center justify-center bg-bg/85 p-8 text-center text-[13px] text-muted">
            {error ?? `${shown} has no final art yet. Run cut and final first.`}
          </div>
        )}
        {data && data.missing.length > 0 && !empty && (
          <div className="absolute top-2 left-2 rounded-md bg-bg/85 px-2 py-1 text-[11.5px] text-pending">No final yet: {data.missing.slice(0, 4).join(', ')}{data.missing.length > 4 ? ` and ${data.missing.length - 4} more` : ''}</div>
        )}
        {effects && !error && !empty && (
          <div className="absolute top-2 right-2 flex max-w-[70%] items-center gap-2 rounded-md bg-bg/85 px-2 py-1 text-[11.5px] text-muted">
            <span className="truncate">{effects.text}</span>
            {effects.to !== undefined && (
              <button type="button" onClick={() => setOver({ target, asset: effects.asset, split: effects.to ?? null })} className="no-drag shrink-0 font-medium text-accent-text hover:underline">
                {effects.to ? 'Show the wind' : 'Back to the art'}
              </button>
            )}
          </div>
        )}
        {(exported || exporting) && (
          <div role="status" className={cx('selectable absolute right-2 bottom-2 max-w-[70%] truncate rounded-md bg-bg/85 px-2 py-1 text-[11.5px]', exported?.failed ? 'text-rejected' : 'text-muted')}>{exporting ? 'Making the export…' : exported?.text}</div>
        )}
        {map && <div className="absolute bottom-2 left-2 rounded-md bg-bg/85 px-2 py-1 text-[11.5px] text-muted">Click a corner of a tile to change its material.</div>}
      </div>

      <div className="shrink-0 border-t border-line bg-surface px-3 py-2">
        {state && state.labels.length > 1 && (
          <div className="mb-2 flex flex-wrap gap-1" role="tablist" aria-label={rig ? 'Clips' : 'Frames'}>
            {rig && (
              <button type="button" role="tab" aria-selected={state.item === -1} onClick={() => engine.current?.select(-1)} className={cx('no-drag h-6 rounded-md px-2 text-[11.5px] font-medium', state.item === -1 ? 'bg-raised text-text ring-1 ring-accent-text' : 'bg-raised text-muted hover:text-text')}>
                All clips
              </button>
            )}
            {state.labels.map((label, i) => (
              <button
                key={label}
                type="button"
                role="tab"
                aria-selected={rig ? state.item === i : state.current === i}
                onClick={() => engine.current?.select(i)}
                className={cx('no-drag h-6 rounded-md px-2 font-mono text-[11.5px]', (rig ? state.item === i : state.current === i) ? 'bg-raised text-text ring-1 ring-accent-text' : state.current === i ? 'bg-raised text-text' : 'bg-raised text-muted hover:text-text')}
              >
                {label}
              </button>
            ))}
          </div>
        )}
        <div className="flex items-center gap-2">
          {state?.moves ? (
            <>
              <IconButton label="One step back  ←" onClick={() => engine.current?.step(-1)}>
                <SkipBack size={14} />
              </IconButton>
              <IconButton label={state.playing ? 'Pause  Space' : 'Play  Space'} onClick={() => engine.current?.setPlaying(!state.playing)}>
                {state.playing ? <Pause size={15} /> : <Play size={15} />}
              </IconButton>
              <IconButton label="One step forward  →" onClick={() => engine.current?.step(1)}>
                <SkipForward size={14} />
              </IconButton>
              <input
                type="range"
                aria-label="Time"
                min={0}
                max={1000}
                value={state.totalMs ? Math.round((state.timeMs / state.totalMs) * 1000) : 0}
                onChange={(e) => {
                  engine.current?.setPlaying(false);
                  engine.current?.seek(Number(e.target.value) / 1000);
                }}
                className="no-drag h-1 min-w-24 flex-1 accent-[#4f6bed]"
              />
              <span className="w-24 shrink-0 text-right font-mono text-[11px] text-muted tabular-nums">
                {seconds(state.timeMs)} / {seconds(state.totalMs)}
              </span>
              <select aria-label="Speed" className="no-drag h-6 rounded-md border border-line bg-bg px-1 text-[11.5px]" value={state.speed} onChange={(e) => engine.current?.setSpeed(Number(e.target.value))}>
                {SPEEDS.map((speed) => (
                  <option key={speed} value={speed}>
                    {speed}x
                  </option>
                ))}
              </select>
            </>
          ) : (
            <span className="flex-1 text-[11.5px] text-muted">{state ? (map ? 'A map from the 16 tiles' : state.mode === 'tiles' ? 'The texture, 4 by 4' : rig ? 'This art has no clip and no rest motion' : 'Still art') : 'Loading the art…'}</span>
          )}
          <span className="mx-1 h-4 w-px shrink-0 bg-line" />
          <Toggle on={overlays.bounds} onChange={(bounds) => setOverlays((before) => ({ ...before, bounds }))} hint={state?.mode === 'tiles' || map ? 'The joins between the tiles' : 'The frame of each part'}>
            {state?.mode === 'tiles' || map ? 'Joins' : 'Bounds'}
          </Toggle>
          {(rig || map) && (
            <Toggle on={overlays.joints} onChange={(joints) => setOverlays((before) => ({ ...before, joints }))} hint={map ? 'The material of each corner' : 'The joint that each part turns about. The root is amber.'}>
              {map ? 'Corners' : 'Joints'}
            </Toggle>
          )}
          {(rig || state?.mode === 'frames') && (
            <Toggle on={overlays.anchor} onChange={(anchor) => setOverlays((before) => ({ ...before, anchor }))} hint="The pivot of the art, and the line of the ground through it">
              Pivot
            </Toggle>
          )}
          {Boolean(state?.lights) && (
            <Toggle on={overlays.lights} onChange={(lights) => setOverlays((before) => ({ ...before, lights }))} hint="The light points of the art, with their flicker. Bounds adds a ring at the size of each point.">
              Lights
            </Toggle>
          )}
          {state?.mode === 'frames' && state.moves && (
            <Toggle on={overlays.onion} onChange={(onion) => setOverlays((before) => ({ ...before, onion }))} hint="The frame before this one, faint, under it">
              Onion
            </Toggle>
          )}
          <span className="mx-1 h-4 w-px shrink-0 bg-line" />
          <IconButton label="Smaller  -" onClick={() => engine.current?.zoomBy(-1)}>
            <ZoomOut size={14} />
          </IconButton>
          <span className="w-10 text-center font-mono text-[11px] text-muted tabular-nums">{state ? `${Math.round(state.zoom * 100)}%` : ''}</span>
          <IconButton label="Larger  +" onClick={() => engine.current?.zoomBy(1)}>
            <ZoomIn size={14} />
          </IconButton>
          <IconButton label="Fit  0" onClick={() => engine.current?.setZoom(null)}>
            <Maximize size={13} className={state?.fit ? 'text-accent-text' : undefined} />
          </IconButton>
          {exportable && (
            <>
              <IconButton label="Export this frame as a PNG" disabled={exporting} onClick={() => exportAs('png', 'file')}>
                <Download size={14} />
              </IconButton>
              <IconButton label="Copy this frame as a PNG" disabled={exporting} onClick={() => exportAs('png', 'clipboard')}>
                <ClipboardCopy size={14} />
              </IconButton>
              {state?.moves && (
                <IconButton label={rig && state.item >= 0 ? `Export the clip ${state.labels[state.item]} as a GIF` : 'Export the animation as a GIF'} disabled={exporting} onClick={() => exportAs('gif', 'file')}>
                  <Film size={14} />
                </IconButton>
              )}
              <span className="mx-1 h-4 w-px shrink-0 bg-line" />
            </>
          )}
          <select aria-label="Background" className="no-drag h-6 rounded-md border border-line bg-bg px-1 text-[11.5px]" value={background} onChange={(e) => setBackground(e.target.value as Background)}>
            {BACKGROUNDS.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </select>
        </div>
      </div>
    </div>
  );
}
