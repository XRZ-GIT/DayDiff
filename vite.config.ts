import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// base './' —— 本地优先 + 静态托管，产物要能在任意子路径下打开
export default defineConfig({
  base: './',
  plugins: [react()],
  resolve: {
    // .ts 必须排在 .js 前，否则同名旧文件会被静默选中（date.js 事件）
    extensions: ['.ts', '.tsx', '.js', '.jsx', '.json'],
    alias: { '@': '/src' },
  },
  build: {
    target: 'es2022',
    reportCompressedSize: true,
    rollupOptions: {
      output: {
        // 次包切分：query.ts 静态 import loader，两者必须同块才切得干净
        manualChunks: {
          vendor: ['react', 'react-dom'],
          kb: ['src/kb/query.ts', 'src/kb/loader.ts'],
        },
      },
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    setupFiles: ['vitest.setup.ts'],
  },
});
