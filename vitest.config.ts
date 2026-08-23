import { defineConfig } from 'vitest/config'
import { resolve } from 'node:path'

const MAIN_REPO = resolve(__dirname, '..')

export default defineConfig({
  root: __dirname,
  resolve: {
    alias: {
      '@deepseek-ai/cordis': resolve(MAIN_REPO, 'vendor/cordis'),
      '@deepseek-ai/schemastery': resolve(MAIN_REPO, 'vendor/schemastery'),
      '@deepseek-ai/cosmokit': resolve(MAIN_REPO, 'vendor/cosmokit'),
      '@deepseek-ai/dsh-credentials': resolve(MAIN_REPO, 'packages/credentials/credentials'),
      '@deepseek-ai/dsh-brand': resolve(MAIN_REPO, 'packages/util/brand'),
      '@deepseek-ai/dsh-invariants': resolve(MAIN_REPO, 'packages/runtime-diagnostics/invariants'),
      '@standard-schema/spec': resolve(MAIN_REPO, 'node_modules/.pnpm/@standard-schema+spec@1.1.0/node_modules/@standard-schema/spec'),
    },
  },
  test: {
    root: __dirname,
    include: ['tests/**/*.test.ts'],
    environment: 'node',
  },
})
