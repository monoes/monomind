import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Moves every worker off the developer's real HOME (#347).
const home = (f: string) => fileURLToPath(new URL(`../../../tests/setup/${f}`, import.meta.url));

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', '__tests__/**/*.test.ts'],
    exclude: ['node_modules', 'dist', '**/._*'],
    globalSetup: [home('claude-trees.global.ts'), home('isolated-home.global.ts'), home('tmp-litter.global.ts')],
    setupFiles: [
      home('isolated-home.setup.ts'),
      home('no-fsync.setup.ts'),
      '__tests__/setup/resource-governor.setup.ts',
      '__tests__/setup/no-jev-env.setup.ts',
      '__tests__/setup/org-signature.setup.ts',
      '__tests__/setup/allow-unconfined.setup.ts',
    ],
    globals: true,
    // Cap worker count: this box-class (10 cores / 16 GB) cannot sustain the
    // default ~10 workers when several test files each load a 100MB+ ONNX
    // embedding model and native SQLite per worker — the kernel swaps, every
    // test slows 5-10x, and even 60-90s timeouts trip variably. 4 workers
    // keeps peak memory sane; the suite wall-time is unchanged in practice
    // because the thrash was already serializing everything.
    maxWorkers: 4,
    // 60s default (#683; was 30s): this suite intentionally runs real-fs / real-subprocess
    // tests (init, doctor, memory backends with first-use embedding-model
    // loads). At 15s those tests were green in isolation but timed out
    // variably under full-suite parallel load — pure contention flakiness.
    // Tests that need longer still carry their own explicit timeout.
    testTimeout: 60000,
    // #683: daemon/e2e tests took 40-47s under load average 25-31; hooks (spawned
    // CLIs, daemons) get a generous ceiling. Slow files still set their own timeout.
    hookTimeout: 60000,
    // #522: the Claude runtime uses an installed Claude Code when it finds
    // one; tests must not depend on whether this machine has one.
    env: { MONOMIND_CLAUDE_PATH: 'bundled' },
    server: {
      // @monoes/monobrowse resolves through the pnpm workspace symlink into
      // node_modules, so Vitest externalizes it by default and vi.mock('ws')
      // never intercepts its `import { WebSocket } from 'ws'` — CdpClient
      // ends up making a real network connection in tests. Inline it so the
      // module graph goes through Vite's transform/mock pipeline instead.
      deps: { inline: [/@monoes\/monobrowse/] },
    },
    // Coverage is off by default so the normal edit/test loop stays fast, but
    // it is fully working — run `npm run test:coverage` (or pass --coverage).
    //
    // This block previously read "Disable coverage for CLI package (uses
    // vitest v2)". That rationale was stale: the package is on vitest 4.x, and
    // coverage was verified working here. Because nobody re-tested the claim,
    // there was no measurement of what the ~1,200 tests actually exercise —
    // which meant untested modules had to be found by import analysis instead.
    // Baseline at the time of enabling, with the filters below applied:
    // 34.5% statements, 27.4% branches, 38.6% functions.
    coverage: {
      enabled: false,
      provider: 'v8',
      reporter: ['text-summary', 'json-summary', 'html'],
      reportsDirectory: './coverage',
      // Measure shipped source only — not tests, build output, or generated
      // asset data, which would otherwise dilute the numbers.
      include: ['src/**/*.ts'],
      exclude: [
        'src/**/*.test.ts',
        'src/__tests__/**',
        'src/**/*.d.ts',
        'src/ui/data/**',
      ],
    },
  },
});
