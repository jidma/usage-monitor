import { build as bundle } from 'esbuild';
import { build as page } from 'vite';
import vue from '@vitejs/plugin-vue';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
await bundle({ entryPoints: [path.join(root, 'server/standalone/main.ts')], outfile: path.join(root, 'dist/monitor.cjs'), bundle: true, platform: 'node', target: 'node22', format: 'cjs', external: ['playwright-core'], alias: { '@usage-monitor/shared': path.join(root, 'shared') }, legalComments: 'external' });
await page({ configFile: false, root: path.join(root, 'frontend'), plugins: [vue()], build: { outDir: path.join(root, 'dist/public'), emptyOutDir: true } });
