import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// Tests live in `web/tests`, outside `src`, so the production build's `tsc -b`
// (which includes only `src`) never has to know about the test toolchain.
export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    globals: true,
    include: ['tests/**/*.test.tsx'],
    setupFiles: ['tests/setup.ts'],
  },
});
