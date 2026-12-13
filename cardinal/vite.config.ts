import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const host = process.env.TAURI_DEV_HOST;

// Node 25+ ships an experimental global `localStorage` that shadows jsdom's Storage in test
// workers (it is unusable without `--localstorage-file`). The flag exists since Node 22.
const nodeMajor = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);
const testExecArgv = nodeMajor >= 22 ? ['--no-experimental-webstorage'] : [];

// https://vitejs.dev/config/
export default defineConfig(async () => ({
  plugins: [react()],

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: 'ws',
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell vite to ignore watching `src-tauri`
      ignored: ['**/src-tauri/**'],
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: './src/setupTests.ts',
    execArgv: testExecArgv,
    coverage: {
      reporter: ['text', 'html'],
    },
  },
}));
