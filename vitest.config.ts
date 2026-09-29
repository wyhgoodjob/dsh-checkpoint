import { defineConfig } from 'vitest/config'

// The repo-local suite is harness-free. `tests/harness-checkpoint.spec.ts` is
// the real-composition smoke that must run inside a deepseek-harness checkout
// (see its header); exclude it here so `pnpm test` stays green in this repo.
export default defineConfig({
  test: {
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      'tests/harness-checkpoint.spec.ts',
    ],
  },
})
