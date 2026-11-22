import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: 5173,
    fs: {
      allow: ['..'],
    },
    proxy: {
      '/api': {
        target: process.env.API_TARGET || 'http://localhost:8787',
        changeOrigin: true,
      },
    },
    // Set __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS when serving through a tunnel.
    allowedHosts: (process.env.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS || '')
      .split(',').map((h) => h.trim()).filter(Boolean),
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
});
