import { defineConfig } from 'vitest/config'

// The repo-local suite is harness-free: the git snapshot store runs against a
// real `git` binary and the browser half against a fake Context and React.
// Composition checks that import `@deepseek-ai/dsh-*` are described in
// TESTING.md and are not part of this suite.
export default defineConfig({
  test: {
    exclude: ['**/node_modules/**', '**/dist/**'],
  },
})
