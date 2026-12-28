import { defineConfig } from 'tsup';

export default defineConfig({
  // All files must land flat in dist/: the workers are resolved next to main.js.
  entry: {
    main: 'src/main.ts',
    decodeWorker: 'src/store/decodeWorker.ts',
    drainWorker: 'src/index/drainWorker.ts',
  },
  format: ['cjs'],
  target: 'node20',
  platform: 'node',
  outDir: 'dist',
  bundle: true,
  splitting: false,
  sourcemap: true,
  clean: true,
  external: ['better-sqlite3'],
  loader: { '.graphql': 'text', '.json': 'json' },
});
