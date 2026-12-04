#!/usr/bin/env node
/**
 * 一条命令跑完「改完要验的东西」，并把交付物里那些实测数字直接打出来。
 * 用法：
 *   node scripts/verify.mjs                      全量：tsc ‖ vitest ‖ vite build → check.mjs → 规模统计
 *   node scripts/verify.mjs .qoder-tmp/r1.mjs    先把这批改动落盘，再只跑相关文件用到的用例
 *   node scripts/verify.mjs src/db               只跑某个目录/文件的测试（改一处时用，最快）
 *   node scripts/verify.mjs --fast               跳过 tsc（纯文案改动时用）
 *   node scripts/verify.mjs --full               dist 是新的也强行重跑 build（收尾取证那一轮必须用）
 * 退出码非 0 ＝ 有步骤失败。「实测」那几行可以原样贴进 docs/process-log.md §1。
 *
 * 本机实测（11-24，用于决定哪几步能省）：
 *   tsc --noEmit 冷 2.46s ／ --incremental 热 0.91s   → 改成增量，省 1.5s
 *   vite build 冷 2.16s ／ 热 2.05s（无缓存可吃）      → 只能「dist 比 src 新就跳过」
 *   vitest 全量 5.3s ／ related 三文件 2.50s ／ 单文件 0.82s；--pool=threads 5.9s、--no-isolate 6.5s 都更慢 → 别调
 * 串三轮的代价：串行 9.8s → 三路并排 5.6s → 现在带清单一轮 ≈2.5s。
 * 省下来的都是「本轮不可能失败的那几步」，跳过必须印到「本轮跳过」那行——不印就等于让它冒充跑过。
 *
 * 为什么不 npx：Windows 下 npx 是 .cmd，execFileSync 不带 shell 就直接失败而且没输出，
 * 看起来像"3 秒跑完全绿"，其实一步没跑。这里全部指到 node_modules 里的 JS 入口。
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { commitEdits, loadEdits, planEdits } from './lib-edit.mjs';

const T0 = Date.now();
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const specArg = argv.find(a => !a.startsWith('--') && /\.(mjs|js|json)$/.test(a)) ?? '';
const scope = argv.find(a => !a.startsWith('--') && a !== specArg) ?? '';
const fast = argv.includes('--fast');
const full = argv.includes('--full');
const bin = rel => join(ROOT, 'node_modules', rel);
const skipped = [];

const strip = s => String(s).replace(/\x1b\[[0-9;]*m/g, '');
const runAsync = (exe, args) => new Promise(res => {
  // 计时必须等子进程回来再取：写成 { ms: Date.now() - t0, out: … } 时对象属性按源码顺序求值，
  // 计时会在进程启动前就结束，三步全印 0.0s——那是假绿的另一种形态。
  const t0 = Date.now();
  execFile(process.execPath, [exe, ...args], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20 }, (err, stdout, stderr) => {
    res({ ok: !err, ms: Date.now() - t0, out: strip(`${stdout ?? ''}${stderr ?? ''}`) });
  });
});
const show = (name, r, tail = 0) => {
  const body = r.out.split('\n').filter(l => l.trim());
  let pick = tail ? body.slice(-tail) : body;
  if (!r.ok && tail) {
    // 挂的时候最有用的是「哪一条挂、为什么」，只留尾巴上几行汇总会让人再跑一轮去翻——那才是真慢
    const hits = body.filter(l => /FAIL|Failed Tests|\s×\s|error TS|AssertionError|expected |→/.test(l)).slice(0, 14);
    pick = [...new Set([...hits, ...body.slice(-Math.min(tail, 3))])];
  }
  console.log(`\n── ${name} ${r.ok ? 'OK' : 'FAIL'}（${(r.ms / 1000).toFixed(1)}s）`);
  console.log(pick.join('\n') || '(无输出)');
  return r.ok;
};

// dist 新鲜与否必须和 check.mjs 的「dist 不是过期产物」用同一把尺子：两处各算各的就会一边说新一边说过期
function distFresh() {
  const idx = join(ROOT, 'dist', 'index.html');
  if (!existsSync(idx)) return false;
  let newest = 0;
  const bump = f => { newest = Math.max(newest, statSync(f).mtimeMs); };
  (function walk(dir) {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (name === '_legacy' || name === 'node_modules') continue;
      statSync(p).isDirectory() ? walk(p) : bump(p);
    }
  })(join(ROOT, 'src'));
  for (const rel of ['index.html', 'vite.config.ts', 'package.json']) {
    const p = join(ROOT, rel);
    if (existsSync(p)) bump(p);
  }
  if (existsSync(join(ROOT, 'public'))) {
    for (const name of readdirSync(join(ROOT, 'public'))) bump(join(ROOT, 'public', name));
  }
  return statSync(idx).mtimeMs >= newest;
}

// 第 0 步（可选）：先应用改动清单，再决定测试范围。
// 清单本身用 .mjs（export default [{file,from,to,count}]）：模板字符串里 \s、中文、跨行都是原文，
// 不必像 JSON 那样把反斜杠写两遍——这一条在 Windows 上每年都要咬人一次。
let touched = [];
if (specArg) {
  const edits = await loadEdits(resolve(ROOT, specArg));
  const { staged, fail } = planEdits(ROOT, edits);
  if (fail.length) {
    console.error('改动清单没落盘（有 ' + fail.length + ' 条不对），后面几步跑的是旧代码：\n' + fail.join('\n'));
    process.exit(1);
  }
  commitEdits(ROOT, staged);
  touched = [...staged.keys()];
  console.log(`\n── 落盘 ${touched.length} 个文件（${touched.join(', ')}）`);
}
const hitsSrc = !touched.length || touched.some(f => /^src\//.test(f));

const jobs = [];
if (!fast) {
  const cache = join(ROOT, '.qoder-tmp', 'ts.json');
  mkdirSync(dirname(cache), { recursive: true });
  jobs.push(['tsc --noEmit（增量）', runAsync(bin('typescript/bin/tsc'), ['--noEmit', '--incremental', '--tsBuildInfoFile', cache]), 0]);
} else {
  skipped.push('tsc（--fast）');
}

// 带清单时只跑这些文件被谁测到（vitest related）：改一个 db 文件没必要跑完 355 条。
// 没带清单或 related 一个都没抓到，就退回全量/给定范围。
let testName = '';
if (!hitsSrc) {
  const dirs = [...new Set(touched.map(f => f.split('/')[0]))].join('、');
  skipped.push('单测（本轮只动 ' + dirs + '/，src 没改，用例碰不到）');
} else {
  const vt = () => {
    if (touched.length && !scope) return [bin('vitest/vitest.mjs'), ['related', ...touched, 'run', '--reporter=dot', '--passWithNoTests'], 6, 'vitest related'];
    const args = ['run', '--reporter=dot'];
    if (scope) args.push(scope);
    return [bin('vitest/vitest.mjs'), args, 6, scope ? 'vitest ' + scope : 'vitest 全量'];
  };
  const [testExe, testArgs, testTail, n] = vt();
  testName = n;
  jobs.push([n, runAsync(testExe, testArgs), testTail]);
}

// build 与 check 有先后（check 读这份新 dist），把它们并成一路
const needBuild = full || !distFresh();
if (!needBuild) skipped.push('vite build（dist 不比 src 旧，重跑拿不到新东西）');
jobs.push(['vite build → check.mjs', (async () => {
  const build = needBuild
    ? await runAsync(bin('vite/bin/vite.js'), ['build'])
    : { ok: true, ms: 0, out: '（跳过：dist 比 src 新）' };
  const check = await runAsync(join(ROOT, 'scripts', 'check.mjs'), []);
  return { ok: build.ok && check.ok, ms: build.ms + check.ms, out: build.out + '\n' + check.out, build, check };
})(), 17]);

let pass = true;
const done = [];
for (const [name, p, tail] of jobs) {
  const r = await p;
  done.push([name, r]);
  pass = show(name, r, tail) && pass;
}
const byName = Object.fromEntries(done.map(([n, r]) => [n, r]));
const buildCheck = byName['vite build → check.mjs'];
const tests = byName[testName] ?? { out: '' };

const nFiles = /Test Files\s+(\d+) passed/.exec(tests.out)?.[1] ?? '?';
const nCases = /Tests\s+(\d+) passed/.exec(tests.out)?.[1] ?? '?';
const nFailed = /Tests\s+\d+ passed\s*\|\s*(\d+) failed/.exec(tests.out)?.[1];
const gzip = /([\d.]+) KB（(\d+) 个首屏资源）/.exec(buildCheck?.check?.out ?? '');

const src = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    if (name === '_legacy' || name === 'node_modules') continue;
    const p = join(dir, name);
    statSync(p).isDirectory() ? walk(p) : src.push(p.slice(ROOT.length + 1).replace(/\\/g, '/'));
  }
})(join(ROOT, 'src'));

const isTs = f => /\.tsx?$/.test(f);
const isTest = f => /\.test\.tsx?$/.test(f);
const lines = fs => fs.reduce((n, f) => n + readFileSync(join(ROOT, f), 'utf8').split('\n').length, 0);
const ts = src.filter(isTs), css = src.filter(f => f.endsWith('.css'));

console.log('\n── 实测（贴进 docs/process-log.md §1）');
console.log(`| 代码量 | ${ts.length} 个 ts/tsx / ${lines(ts)} 行`
  + `（产品 ${ts.filter(f => !isTest(f)).length} 文件 ${lines(ts.filter(f => !isTest(f)))}`
  + ` ＋ 测试 ${ts.filter(isTest).length} 文件 ${lines(ts.filter(isTest))}），`
  + `CSS ${css.length} 文件 ${lines(css)} 行 |`);
// related 命中 0 个用例时（纯样式/文档改动）绝不能印「? 用例 全绿」——那是一行长得像实测的谎
const noTests = /No test files found/.test(tests.out);
// 「? 文件 / 446 用例 全绿」曾经蒙过我一次：一个测试文件 transform 失败时 vitest 仍报 passed 用例数，
// 而 `Test Files N passed` 变成了 `29 passed | 1 failed` → 旧正则拿不到就落 '?'，尾巴照样写「全绿」。
// 所以拿不到文件数、或有 failed 的文件/用例，一律当失败：宁可多跑一轮，也不能让假绿进文档。
const filesFailed = /Test Files\s+\d+ passed\s*\|\s*(\d+) failed/.exec(tests.out)?.[1]
  ?? (/Test Files\s+(\d+) failed/.exec(tests.out)?.[1] ?? '');
const testsUnreadable = !!testName && !noTests && (nFiles === '?' || nCases === '?');
if (testsUnreadable || filesFailed) pass = false;
const unit = !testName ? '本轮没跑（被跳过）'
  : noTests ? 'related 没命中任何用例（没有任何测试 import 这轮改的文件）——不代表跑过，收尾要补全量'
  : testsUnreadable ? '读不出「Test Files N passed」——有测试文件没跑成（transform／收集失败），不算绿'
  : nFiles + ' 文件 / ' + nCases + ' 用例'
    + (filesFailed ? `，另有 ${filesFailed} 个文件失败` : nFailed ? `，另有 ${nFailed} 条失败` : ' 全绿')
    + (touched.length ? '（本轮只跑 related，收尾要补一次全量）' : '');
console.log(`| 单测 | ${unit} |`);
console.log(`| 首包 | ${gzip ? gzip[1] + ' KB gzip（' + gzip[2] + ' 个首屏资源）' : '拿不到（check.mjs 没跑到那行）'} |`);
console.log(`| 本轮跳过 | ${skipped.length ? skipped.join('、') : '无：tsc / 单测 / 构建 / 检查都跑了'} |`);
console.log(`| 本轮耗时 | ${((Date.now() - T0) / 1000).toFixed(2)}s${skipped.length ? '（收尾取证请跑一次 --full 且不带清单）' : ''} |`);

process.exit(pass ? 0 : 1);
