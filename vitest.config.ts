import { defineConfig } from 'vitest/config'

export default defineConfig({
  root: __dirname,
  test: {
    root: __dirname,
    include: ['tests/**/*.test.ts'],
    environment: 'node',
  },
})
