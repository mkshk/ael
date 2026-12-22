import react from '@vitejs/plugin-react';
import { defineConfig } from 'electron-vite';

// Everything is bundled (the app has no runtime `dependencies`), so the packaged app ships
// no node_modules. The preload script is CommonJS because sandboxed preloads cannot load ES
// modules; it follows from package.json having no "type": "module".
export default defineConfig({
  main: {
    build: { externalizeDeps: false, sourcemap: false },
  },
  preload: {
    build: { externalizeDeps: false, sourcemap: false },
  },
  renderer: {
    plugins: [react()],
    build: { sourcemap: false },
  },
});
