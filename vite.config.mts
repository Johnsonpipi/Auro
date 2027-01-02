import react from '@vitejs/plugin-react';
import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'path';
import { defineConfig, type Plugin } from 'vite';

// PDF.js requests these by their original filenames, including the trailing
// directory separator. Keep licenses alongside the fonts in packaged builds.
function pdfAssets(): Plugin {
  const root = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  const files = new Map<string, string>();
  for (const dir of ['cmaps', 'standard_fonts']) {
    for (const entry of readdirSync(resolve(root, dir), { withFileTypes: true })) {
      if (entry.isFile()) files.set(`pdfjs/${dir}/${entry.name}`, resolve(root, dir, entry.name));
    }
  }
  return {
    name: 'pdf-assets',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const file = files.get(req.url?.slice(1) ?? '');
        if (!file) return next();
        res.setHeader('Content-Type', 'application/octet-stream');
        res.end(readFileSync(file));
      });
    },
    generateBundle() {
      for (const [fileName, file] of files) {
        this.emitFile({ type: 'asset', fileName, source: readFileSync(file) });
      }
    },
  };
}

// Dev server only: React refresh adds an inline script and talks over a websocket, which the pages' CSP blocks.
// Only extends default-src so page-specific directives (e.g. media-src 'self' aside-media: blob: data:) stay intact.
const devCsp: Plugin = {
  name: 'dev-csp',
  apply: 'serve',
  transformIndexHtml: (html) => html.replace("default-src 'self'", "default-src 'self'; script-src 'self' 'unsafe-inline'; connect-src 'self' ws:"),
};

// Renderer bundles dynamically import English locale catalogs on demand instead of bundling ~488 KB
// of English strings into api.js / prep.js for default zh-CN boots. Main process still loads them synchronously.
const VIRTUAL_EN_SYNC = '\0auro-renderer-en-sync';
const VIRTUAL_STUDIO_EN_SYNC = '\0auro-renderer-studio-en-sync';
const rendererLazyLocales: Plugin = {
  name: 'renderer-lazy-locales',
  enforce: 'pre',
  resolveId(source) {
    const normalized = source.replace(/\\/g, '/');
    if (/(?:^|\/)locales\/en-sync(?:\.ts)?$/.test(normalized)) return VIRTUAL_EN_SYNC;
    if (/(?:^|\/)locales\/studio-en-sync(?:\.ts)?$/.test(normalized)) return VIRTUAL_STUDIO_EN_SYNC;
    return null;
  },
  load(id) {
    if (id === VIRTUAL_EN_SYNC) return 'export function loadSyncEnglish() { return null; }\n';
    if (id === VIRTUAL_STUDIO_EN_SYNC) return 'export function loadSyncStudioEnglish() { return null; }\n';
    return null;
  },
};

// Builds the windows (HUD, prep, and the hidden microphone recorder) into build/renderer, next to the compiled main process.
export default defineConfig({
  root: 'src',
  base: './',
  plugins: [rendererLazyLocales, react(), devCsp, pdfAssets()],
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
        pdfRender: resolve(import.meta.dirname, 'src/pdf-render.html'),
        mini: resolve(import.meta.dirname, 'src/mini.html'),
        presenter: resolve(import.meta.dirname, 'src/presenter.html'),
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
          if (
            id.includes('/node_modules/antd/') &&
            !id.includes('/locale/en_US')
          ) {
            return 'vendor-antd';
          }
          // Only group antd's shared lower-level runtime deps into vendor-rc so vendor-antd -> vendor-rc
          // stays strictly acyclic without pulling lazy-only packages (@dnd-kit, cmdk, @radix-ui, react-dropzone)
          // into the eager prep entry.
          if (
            id.includes('/node_modules/@rc-component/') ||
            id.includes('/node_modules/@ant-design/') ||
            id.includes('/node_modules/rc-') ||
            id.includes('/node_modules/@babel/runtime/') ||
            id.includes('/node_modules/@emotion/') ||
            id.includes('/node_modules/clsx/') ||
            id.includes('/node_modules/classnames/') ||
            id.includes('/node_modules/dayjs/') ||
            id.includes('/node_modules/stylis/') ||
            id.includes('/node_modules/scroll-into-view-if-needed/') ||
            id.includes('/node_modules/compute-scroll-into-view/') ||
            id.includes('/node_modules/resize-observer-polyfill/') ||
            id.includes('/node_modules/throttle-debounce/')
          ) {
            return 'vendor-rc';
          }
          return undefined;
        },
      },
    },
  },
});
