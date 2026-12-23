import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'electron-vite';
import path from 'node:path';

// `@core` is the CLI source. The app imports types from it only, so no CLI code is in a bundle.
const alias = { '@core': path.resolve(__dirname, '../src') };

export default defineConfig({
  main: { resolve: { alias } },
  preload: { resolve: { alias } },
  renderer: {
    resolve: { alias },
    plugins: [react(), tailwindcss()],
    build: { rollupOptions: { input: { index: path.resolve(__dirname, 'src/renderer/index.html'), panel: path.resolve(__dirname, 'src/renderer/panel.html') } } },
  },
});
