#!/usr/bin/env node
/**
 * 全仓接口图：一次调用拿回「每个文件导出什么、签名长什么样」，省掉 grep 一轮＋read 一轮的往返。
 * 用法：
 *   node scripts/map.mjs                 全部 src
 *   node scripts/map.mjs db ui           只看路径含这些片段的文件
 *   node scripts/map.mjs --tests         连测试文件一起列（默认不列，测试里没有对外接口）
 * 只读正则、不引编译器：这是导航图，不是类型检查——类型对不对归 tsc，这张图只负责让你少走两轮。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2).filter(a => !a.startsWith('--'));
const showTests = process.argv.includes('--tests');

const files = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (name === '_legacy' || name === 'node_modules') continue;
    const p = join(dir, name);
    statSync(p).isDirectory() ? walk(p) : /\.tsx?$/.test(p) && files.push(p.slice(ROOT.length + 1).replace(/\\/g, '/'));
  }
})(join(ROOT, 'src'));

// export const x = (…) / export function x(…) / export class X / export interface X / export type X = …
const SIG = /^\s*export\s+(?:async\s+)?(?:default\s+)?(?:const|let|function|class|interface|type|enum)\s+([A-Za-z0-9_$]+)/;
const ONE = /^\s*export\s+(?:declare\s+)?(?:const|let|function|class|interface|type|enum)\s+(.{0,110})/;

let n = 0;
for (const f of files) {
  if (!showTests && /\.test\.tsx?$/.test(f)) continue;
  if (argv.length && !argv.some(a => f.includes(a))) continue;
  const src = readFileSync(join(ROOT, f), 'utf8');
  const out = [];
  src.split('\n').forEach((line, i) => {
    const m = SIG.exec(line);
    if (!m) return;
    let sig = (ONE.exec(line)?.[1] ?? m[1]).trim();
    // 跨行签名：箭头/函数体换行写的，往下多接两行，够看清参数就停
    if (/[({,]$/.test(sig)) {
      for (let k = i + 1; k < Math.min(src.split('\n').length, i + 3) && /[({,]$/.test(sig); k++) {
        sig = sig + ' ' + src.split('\n')[k].trim();
      }
    }
    out.push(`${i + 1}: ${sig.replace(/\s+/g, ' ').slice(0, 132)}`);
  });
  n++;
  console.log(`\n▌${f}  ${src.split('\n').length} 行`);
  console.log(out.length ? out.map(s => '  ' + s).join('\n') : '  （无导出：内部实现或纯样式/常量）');
}
console.log(`\n共 ${n} 个文件`);
