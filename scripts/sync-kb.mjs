/**
 * 把词典同步进 web 产物（feature-gap §6.6：`rike/web` 必须能独立构建）。
 * 做法：docs/kb/dist/kb.json → rike/web/public/kb.json（public 下的文件 vite 原样拷进 dist）。
 * 之后 loader 只取 `./kb.json`，src 里不再出现跨仓 import，vite 的 fs.allow 也可以撤掉。
 * 用法：`node scripts/sync-kb.mjs`（也是 npm run kb 的第二步）。缺源文件就报错退出，不许静默。
 */
import { copyFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'docs', 'kb', 'dist', 'kb.json');
const DST = join(ROOT, 'public', 'kb.json');

if (!existsSync(SRC)) {
  console.error('FAIL 找不到词典源：' + SRC + '\n     先跑 node docs/kb/build.mjs');
  process.exit(1);
}
const a = statSync(SRC);
const same = existsSync(DST) && statSync(DST).size === a.size && readFileSync(SRC).equals(readFileSync(DST));
if (same) {
  console.log('public/kb.json 已是最新（' + a.size.toLocaleString() + ' 字节），未复制');
} else {
  copyFileSync(SRC, DST);
  console.log('已同步 public/kb.json：' + a.size.toLocaleString() + ' 字节');
}
const after = statSync(DST).size;
if (after < 200_000) { console.error('FAIL 词典只有 ' + after + ' 字节，不像完整版'); process.exit(1); }
