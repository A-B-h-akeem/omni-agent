import * as esbuild from 'esbuild';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';

// Chart/diagram libraries are shipped inside the extension so they work offline.
const VENDOR = {
  'vega.min.js': 'node_modules/vega/build/vega.min.js',
  'vega-lite.min.js': 'node_modules/vega-lite/build/vega-lite.min.js',
  'vega-embed.min.js': 'node_modules/vega-embed/build/vega-embed.min.js',
  'mermaid.min.js': 'node_modules/mermaid/dist/mermaid.min.js',
  'model-viewer.min.js': 'node_modules/@google/model-viewer/dist/model-viewer-umd.min.js',
  'mediabunny.min.mjs': 'node_modules/mediabunny/dist/bundles/mediabunny.min.mjs',
};
mkdirSync('media/vendor', { recursive: true });
for (const [name, src] of Object.entries(VENDOR)) {
  if (!existsSync(src)) throw new Error(`Missing ${src}; run npm install`);
  copyFileSync(src, `media/vendor/${name}`);
}

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

const ctx = await esbuild.context({
  entryPoints: ['src/extension.ts'],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  outfile: 'dist/extension.js',
  external: ['vscode'],
  alias: { 'vega-canvas': './src/shims/vegaCanvas.ts' },
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
});

if (watch) {
  await ctx.watch();
} else {
  await ctx.rebuild();
  await ctx.dispose();
}
