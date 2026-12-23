import { net, protocol } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** The scheme the renderer loads project images with. The renderer has no file access of its own. */
export const FILE_SCHEME = 'ukiyo-file';

const IMAGE = /\.(png|gif|jpe?g|webp)$/i;

/** The folders the renderer can read images from: the art folders of the listed projects. */
let roots: string[] = [];

export function setFileRoots(folders: (string | undefined)[]): void {
  roots = [...new Set(folders.filter((f): f is string => Boolean(f)).map((f) => path.resolve(f)))];
}

const inside = (file: string, root: string) => file === root || file.startsWith(`${root}${path.sep}`);

/** A file the renderer asked for. Null when it is not an image in an art folder of a listed project. */
export function allowedFile(requested: string): string | null {
  const file = path.resolve(requested);
  if (!IMAGE.test(file) && !(file.endsWith('.json') && roots.some((root) => inside(file, root)))) return null;
  let real: string;
  try {
    // A link inside an art folder must not lead outside it.
    real = fs.realpathSync(file);
  } catch {
    return null;
  }
  const realRoots = roots.flatMap((root) => {
    try {
      return [fs.realpathSync(root)];
    } catch {
      return [];
    }
  });
  return realRoots.some((root) => inside(real, root)) ? real : null;
}

export function registerScheme(): void {
  protocol.registerSchemesAsPrivileged([{ scheme: FILE_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);
}

/** `ukiyo-file://local/<absolute path>` */
export function handleFiles(): void {
  protocol.handle(FILE_SCHEME, (request) => {
    const url = new URL(request.url);
    const file = allowedFile(decodeURIComponent(url.pathname));
    if (!file) return new Response('not allowed', { status: 403 });
    // The Stage draws the art with WebGL, which reads an image of another origin only with this header.
    return net.fetch(pathToFileURL(file).toString()).then((found) => {
      const headers = new Headers(found.headers);
      headers.set('Access-Control-Allow-Origin', '*');
      return new Response(found.body, { status: found.status, headers });
    });
  });
}
