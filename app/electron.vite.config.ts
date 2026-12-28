import { resolve } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'electron-vite';
import { checkAuthConfig } from './src/main/auth/config';

// Everything is bundled (the app has no runtime `dependencies`), so the packaged app ships
// no node_modules. The preload script is CommonJS because sandboxed preloads cannot load ES
// modules; it follows from package.json having no "type": "module".
//
// `license` writes the licence texts of every bundled package next to each bundle
// (out/main/third-party-licenses.md, out/renderer/third-party-licenses.md). The About
// screen shows the renderer's; both ship inside app.asar.
const license = { fileName: 'third-party-licenses.md' };

// The renderer is one bundle of about 1.5 MB, read from inside app.asar rather than over a
// network, so Vite's 500 kB chunk warning (written for websites) does not apply.
const chunkSizeWarningLimit = 2500;

// @xyflow/react ships React-Compiler output and depends on react-compiler-runtime, whose
// module-level "use no memo" directive only means something to the React Compiler. The app
// does not run the compiler, so dropping the directive when bundling changes nothing.
function quietRendererWarnings(
  warning: { code?: string; id?: string; message: string },
  warn: (warning: { code?: string; id?: string; message: string }) => void,
): void {
  if (warning.code === 'MODULE_LEVEL_DIRECTIVE' && warning.message.includes('react-compiler-runtime')) return;
  warn(warning);
}

// The Supabase project the build signs in with (src/main/auth/config.ts; supabase/SETUP.md). Checked
// here, so a build with a secret or service-role key in it fails instead of shipping the key.
// Without the variables the build has no sign-in.
const auth = checkAuthConfig({
  url: process.env.AEL_SUPABASE_URL,
  key: process.env.AEL_SUPABASE_PUBLISHABLE_KEY,
  site: process.env.AEL_SITE_URL,
});
const bakedAuth = auth ? { url: auth.url, key: auth.publishableKey, site: auth.site ?? '' } : {};

export default defineConfig({
  main: {
    build: { externalizeDeps: false, sourcemap: false, license },
    define: { __AEL_AUTH__: JSON.stringify(bakedAuth) },
  },
  preload: {
    build: { externalizeDeps: false, sourcemap: false },
  },
  renderer: {
    plugins: [react(), tailwindcss()],
    build: {
      sourcemap: false,
      minify: true,
      license,
      chunkSizeWarningLimit,
      // Every asset is a file of its own. Vite would inline small ones as data: URLs, and the
      // CSP (font-src 'self') refuses fonts from data: URLs, so a small font subset was lost.
      assetsInlineLimit: 0,
      // Three pages: the app, the banner computer use shows while it has a session (overlay.html), and the bar
      // of a task's browser window (browser-bar.html).
      rolldownOptions: {
        onwarn: quietRendererWarnings,
        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
          overlay: resolve(__dirname, 'src/renderer/overlay.html'),
          'browser-bar': resolve(__dirname, 'src/renderer/browser-bar.html'),
        },
      },
    },
  },
});
