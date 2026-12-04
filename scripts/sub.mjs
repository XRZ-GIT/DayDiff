#!/usr/bin/env node
/**
 * 批量精确替换（给「一个概念改到全仓」这种改动用的，替代一段段 shell heredoc）。
 * 用法：node scripts/sub.mjs .qoder-tmp/r1.mjs
 *      node scripts/sub.mjs .qoder-tmp/r1.json
 * 清单形状两条路都行（内核在 scripts/lib-edit.mjs）：
 *   // .mjs —— 推荐：模板字符串里 \s、中文、跨行都按原文算，不用把反斜杠写两遍
 *   export default [{ file: 'src/db/task.ts', from: `const a = /\\s+/`, to: 'const a = /\\d+/', count: 1 }];
 *   // .json —— 兼容老写法：{ "edits": [ { "file": …, "from": …, "to": …, "count": 2 } ] }
 * 规则：count 省略＝必须恰好命中 1 次，0 次或多次都报错；传 "all" 才允许任意多次；
 * 任何一条失败就整批不落盘；读写一律 utf8；跨行替换不用管文件是 LF 还是 CRLF。
 * 想「改完直接看还有没有绿」用 verify.mjs：`node scripts/verify.mjs .qoder-tmp/r1.mjs` 一条跑完。
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { commitEdits, loadEdits, planEdits } from './lib-edit.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const edits = await loadEdits(join(ROOT, process.argv[2] ?? ''));
const { staged, fail } = planEdits(ROOT, edits);

if (fail.length) {
  console.error('未落盘（有 ' + fail.length + ' 条不对）：\n' + fail.join('\n'));
  process.exit(1);
}
commitEdits(ROOT, staged);
console.log(`已改 ${staged.size} 个文件，共 ${edits.length} 条替换`);
