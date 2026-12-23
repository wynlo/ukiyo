import type { ProjectGroup } from '@core/projects';
import type { ProjectSnapshot } from '@core/bridge/snapshot';
import type { QueueEntry } from '@core/queue/store';

export type { ProjectGroup, ProjectSnapshot, QueueEntry };
export type Check = { name: string; ok: boolean; details: string[] };
export type AppUpdate = { version: string; url: string };
export type AppInfo = { version: string; packaged: boolean; cli: string; electron: string; dark: boolean; update: AppUpdate | null };
export type SetupState = { codex: string | null; version: string | null; login: boolean };
export type AppEvent = { event: string; data: any };

declare global {
  interface Window {
    ukiyo: { call: (method: string, params?: unknown) => Promise<any>; on: (handler: (event: AppEvent) => void) => () => void };
  }
}

export const call = <T = any>(method: string, params?: unknown): Promise<T> => window.ukiyo.call(method, params) as Promise<T>;
export const onEvent = (handler: (event: AppEvent) => void) => window.ukiyo.on(handler);

/** An image of a project, through the file protocol of the app. `v` changes when the file does, so a new image shows. */
export const fileUrl = (file: string, v?: string | number) => `ukiyo-file://local${file.split('/').map(encodeURIComponent).join('/')}${v === undefined ? '' : `?v=${v}`}`;

/** The message of an error from the main process, without the IPC prefix of Electron. */
export const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
