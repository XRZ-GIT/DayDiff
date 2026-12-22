import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

// base './' —— 本地优先 + 静态托管，产物要能在任意子路径下打开
export default defineConfig({
  base: './',
  plugins: [react(), {
    name: 'daydiff-offline-assets',
    apply: 'build',
    writeBundle(options, bundle) {
      // 构建后才知道分包文件名。只处理本次构建的静态资源，不扫描用户目录。
      const dir = options.dir ?? 'dist';
      const sw = join(dir, 'sw.js');
      const assets = Object.keys(bundle).filter(name => /\.(js|css)$/.test(name)).sort();
      const hash = createHash('sha256').update(JSON.stringify(assets))
        .update(readFileSync(join(dir, 'index.html'))).update(readFileSync(join(dir, 'kb.json'))).digest('hex').slice(0,16);
      const script = readFileSync(sw,'utf8')
        .replace('daydiff-v4', 'daydiff-v5-'+hash)
        .replace('/* build-assets */', JSON.stringify(assets).slice(1,-1));
      writeFileSync(sw,script);
    },
  }],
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
