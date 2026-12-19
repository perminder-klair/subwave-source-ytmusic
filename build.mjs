// Bundles src/ and youtubei.js into index.mjs: the router installs nothing,
// so the plugin ships as one file. MINIFY=0 keeps it readable for debugging.
import { build } from 'esbuild';

await build({
  entryPoints: ['src/index.mjs'],
  outfile: 'index.mjs',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  minify: process.env.MINIFY !== '0',
  legalComments: 'linked',
  logLevel: 'warning',
  // Some bundled CommonJS code calls require() for Node built-ins.
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
