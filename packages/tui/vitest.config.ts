import { defineConfig } from 'vitest/config';

// Capped on purpose: the vitest default is one fork per core minus one, and several agents running suites at once piled up dozens of processes.
// The global setup lets at most 2 full runs go at once on the machine (scripts/full-run-lock.mjs); a run of selected files is not limited. Each run also gets a temp folder of its own (TMPDIR), removed when it ends.
export default defineConfig({
  test: { include: ['test/**/*.test.ts'], pool: 'forks', maxWorkers: 3, minWorkers: 1, globalSetup: ['../../scripts/test-global-setup.mjs'] },
});
