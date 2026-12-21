import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

// The app itself is built by scripts/build.mjs and vite.renderer.ts. This file configures Vitest
// and lets the shadcn CLI recognise the project as Vite.
export default defineConfig({
  resolve: {
    alias: {
      '@': resolve(import.meta.dirname, 'src/renderer/src'),
      '@shared': resolve(import.meta.dirname, 'src/shared'),
    },
  },
  test: { include: ['tests/**/*.test.ts', 'src/renderer/src/**/*.test.tsx'], environment: 'node' },
})
