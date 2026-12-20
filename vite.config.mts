import react from '@vitejs/plugin-react';
import { resolve } from 'path';
import { defineConfig, type Plugin } from 'vite';

// Dev server only: React refresh adds an inline script and talks over a websocket, which the pages' CSP blocks.
// Only extends default-src so page-specific directives (e.g. media-src 'self' aside-media: blob: data:) stay intact.
const devCsp: Plugin = {
  name: 'dev-csp',
  apply: 'serve',
  transformIndexHtml: (html) => html.replace("default-src 'self'", "default-src 'self'; script-src 'self' 'unsafe-inline'; connect-src 'self' ws:"),
};

// Builds the windows (HUD, prep, and the hidden microphone recorder) into build/renderer, next to the compiled main process.
export default defineConfig({
  root: 'src',
  base: './',
  plugins: [react(), devCsp],
  build: {
    target: 'es2022',
    outDir: '../build/renderer',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        hud: resolve(import.meta.dirname, 'src/hud.html'),
        prep: resolve(import.meta.dirname, 'src/prep.html'),
        listen: resolve(import.meta.dirname, 'src/listen.html'),
        stage: resolve(import.meta.dirname, 'src/stage.html'),
        mini: resolve(import.meta.dirname, 'src/mini.html'),
      },
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return;
          if (id.includes('/node_modules/pdfjs-dist/')) return 'vendor-pdfjs';
          if (id.includes('/node_modules/@remixicon/')) return 'vendor-icons';
          if (
            id.includes('/node_modules/react/') ||
            id.includes('/node_modules/react-dom/') ||
            id.includes('/node_modules/scheduler/')
          ) {
            return 'vendor-react';
          }
          if (id.includes('/node_modules/antd/')) return 'vendor-antd';
          // Put antd's lower-level dependencies (@rc-component, @ant-design, @babel/runtime, clsx, etc.)
          // in a single shared chunk so vendor-antd -> vendor-rc stays strictly acyclic.
          return 'vendor-rc';
        },
      },
    },
  },
});
