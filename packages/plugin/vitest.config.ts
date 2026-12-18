import { defineConfig } from 'vitest/config';

// Capped on purpose: the vitest default is one fork per core minus one, and several agents running suites at once piled up dozens of processes.
export default defineConfig({
  test: { include: ['test/**/*.test.ts'], pool: 'forks', maxWorkers: 3, minWorkers: 1 },
});
