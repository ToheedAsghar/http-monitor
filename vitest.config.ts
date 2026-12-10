import { defineConfig } from 'vitest/config'

// https://vitest.dev/guide/projects
export default defineConfig({
  test: {
    projects: ['./vitest.worker.config.ts', './vitest.web.config.ts'],
    // Coverage is only configurable at the root. workerd needs Istanbul:
    // https://developers.cloudflare.com/workers/testing/vitest-integration/known-issues/
    coverage: {
      provider: 'istanbul',
      // Also lists source files that no test imports.
      include: ['src/**/*.{ts,tsx}'],
      // Only the monitor is gated: https://vitest.dev/config/coverage
      thresholds: {
        'src/worker/monitor/**': { lines: 90, branches: 90 },
      },
    },
  },
})
