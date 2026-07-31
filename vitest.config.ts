import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/**/test/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
    environment: 'node',
    // Workspace leases and daemon sockets are process-global; keep runs serial so
    // tests that spin a daemon don't contend for the same port or sqlite file.
    pool: 'forks',
    poolOptions: { forks: { singleFork: true } },
    testTimeout: 30_000,
    server: {
      deps: {
        // `node:sqlite` is newer than this Vite's builtin list, so it tries to
        // resolve it as a package and fails. Hand it straight to Node.
        external: [/^node:sqlite$/],
      },
    },
  },
});
