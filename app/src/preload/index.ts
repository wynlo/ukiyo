import { contextBridge, ipcRenderer } from 'electron';

/** The API of the pages: one function for requests and one for events. */
contextBridge.exposeInMainWorld('ukiyo', {
  call: (method: string, params?: unknown) => ipcRenderer.invoke('ukiyo:call', method, params),
  on: (handler: (event: { event: string; data: unknown }) => void) => {
    const listener = (_event: unknown, payload: { event: string; data: unknown }) => handler(payload);
    ipcRenderer.on('ukiyo:event', listener);
    return () => ipcRenderer.removeListener('ukiyo:event', listener);
  },
});
