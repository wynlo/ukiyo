import { z } from 'zod';

/*
 * The protocol between the desktop app and `ukiyo bridge`. Each message is one
 * JSON line. The app writes requests to the bridge's stdin. The bridge writes
 * responses and events to its stdout. The bridge opens no network port.
 *
 *   request   {"id": 1, "method": "projects.list", "params": {}}
 *   response  {"id": 1, "ok": true, "result": ...}  or  {"id": 1, "ok": false, "error": "..."}
 *   event     {"event": "changed", "data": {...}}
 */

export const PROTOCOL_VERSION = 1;

export const requestSchema = z.object({ id: z.union([z.number(), z.string()]), method: z.string(), params: z.unknown().optional() });
export type BridgeRequest = z.infer<typeof requestSchema>;
export type BridgeResponse = { id: number | string; ok: true; result: unknown } | { id: number | string | null; ok: false; error: string };

const config = z.string().min(1);
const refs = z.object({ add: z.array(z.string()).optional(), only: z.array(z.string()).optional(), none: z.boolean().optional(), max: z.number().int().min(0).optional(), pending: z.boolean().optional() }).strict();
const reviewStatus = z.enum(['approved', 'rejected', 'pending']);

/** The commands a job can run. Each one is a `ukiyo` command with `--events`. */
export const JOB_COMMANDS = ['gen', 'animate', 'edit', 'cut', 'final', 'motion', 'sheet', 'proof', 'pack', 'redo', 'restore'] as const;
export type JobCommand = (typeof JOB_COMMANDS)[number];

/** Flags that get art past a check. The app has no control for them, and the bridge refuses them. */
export const REFUSED_FLAGS = ['--allow-small', '--no-gates', '--allow-pending', '--allow-pending-plans', '--allow-drop'] as const;

export const methods = {
  hello: z.object({}).strict(),
  'projects.list': z.object({}).strict(),
  'projects.add': z.object({ path: z.string().min(1), nested: z.boolean().optional() }).strict(),
  'projects.remove': z.object({ config }).strict(),
  'project.snapshot': z.object({ config, watch: z.boolean().optional() }).strict(),
  'project.unwatch': z.object({ config }).strict(),
  'quota.get': z.object({ config: config.optional() }).strict(),
  'health.get': z.object({ config: config.optional() }).strict(),
  'target.detail': z.object({ config, target: z.string().min(1) }).strict(),
  'queue.add': z
    .object({
      config,
      entries: z.array(z.object({ command: z.enum(['gen', 'animate', 'edit']), target: z.string().min(1), asset: z.string().optional(), instruction: z.string().optional(), force: z.boolean().optional() }).strict()).min(1),
      refs: refs.optional(),
      priority: z.number().int().optional(),
      by: z.string().optional(),
      session: z.string().optional(),
    })
    .strict(),
  'queue.remove': z.object({ config, keys: z.array(z.string()).optional(), done: z.boolean().optional() }).strict(),
  'queue.retry': z.object({ config, keys: z.array(z.string()).min(1) }).strict(),
  'queue.priority': z.object({ config, id: z.string().min(1), priority: z.number().int() }).strict(),
  'queue.log': z.object({ config, lines: z.number().int().min(1).max(2000).optional() }).strict(),
  'review.assets': z.object({ config, target: z.string().min(1), assets: z.array(z.string()).optional(), status: reviewStatus, note: z.string().optional() }).strict(),
  'review.plan': z.object({ config, target: z.string().min(1), status: reviewStatus, note: z.string().optional() }).strict(),
  'review.lights': z.object({ config, target: z.string().min(1), asset: z.string().min(1), status: reviewStatus, note: z.string().optional() }).strict(),
  'review.effects': z.object({ config, target: z.string().min(1), asset: z.string().min(1), status: reviewStatus, note: z.string().optional() }).strict(),
  'review.items': z.object({ config, status: z.enum(['pending', 'approved', 'rejected', 'all']).optional() }).strict(),
  'target.scene': z.object({ config, target: z.string().min(1) }).strict(),
  'stage.export': z
    .object({
      config,
      target: z.string().min(1),
      format: z.enum(['png', 'gif']),
      /** A colour as #rrggbb. Without one, a PNG of one frame keeps its alpha, and other exports get the style background. */
      background: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
      /** Rigged art: the index of a clip in the timeline. Without one, the full timeline. */
      clip: z.number().int().min(0).optional(),
      /** Rigged art, PNG: the time of the pose in ms. */
      ms: z.number().min(0).optional(),
      /** Frames, PNG: the asset. */
      frame: z.string().optional(),
      fps: z.number().min(1).max(30).optional(),
    })
    .strict(),
  'job.start': z.object({ config, command: z.enum(JOB_COMMANDS), args: z.array(z.string()).optional() }).strict(),
  'job.stop': z.object({ id: z.string().min(1) }).strict(),
  'job.list': z.object({}).strict(),
} as const;

export type MethodName = keyof typeof methods;
export type Params<M extends MethodName> = z.infer<(typeof methods)[M]>;

export type ChangedEvent = { config: string; what: 'queue' | 'manifest' | 'art' };
export type JobInfo = { id: string; config: string; command: JobCommand; args: string[]; pid?: number; startedAt: string; finishedAt?: string; code?: number | null; state: 'running' | 'done' | 'failed' | 'stopped' };
export type BridgeEvent =
  | { event: 'changed'; data: ChangedEvent }
  | { event: 'job.event'; data: { id: string; event: unknown } }
  | { event: 'job.output'; data: { id: string; line: string } }
  | { event: 'job.exit'; data: JobInfo };
