import { readFile } from 'node:fs/promises';
import { build } from 'esbuild';

const joseLicense = await readFile(new URL('./node_modules/jose/LICENSE.md', import.meta.url), 'utf8');
await build({
  entryPoints: ['worker.mjs'],
  bundle: true,
  platform: 'browser',
  target: 'es2022',
  format: 'esm',
  outfile: 'dist/worker.mjs',
  banner: { js: '/*! jose\n' + joseLicense + '\n*/' }
});
