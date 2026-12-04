#!/usr/bin/env node
/**
 * 批量精确替换的共用内核（sub.mjs 与 verify.mjs 都调它，避免两份实现分叉）。
 * 规则一条没变：count 省略＝恰好 1 次；任何一条不对就整批不落盘；读写一律 utf8；
 * 跨行替换不管文件是 LF 还是 CRLF，两种行尾都试，取命中要数的那种。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** @returns {{ staged: Map<string,string>, fail: string[], touched: string[] }} */
export function planEdits(root, edits) {
  const staged = new Map();
  const fail = [];
  for (const [i, e] of edits.entries()) {
    const path = join(root, e.file);
    const prev = staged.get(e.file);
    let text = prev;
    if (text === undefined) {
      try {
        text = readFileSync(path, 'utf8');
      } catch (err) {
        fail.push(`#${i} ${e.file}：读不到（${err.code}）—— 路径按仓库根相对，仓库外的文件要写 ../../`);
        continue;
      }
    }
    const cands = e.from.includes('\n')
      ? [e.from.replace(/\r?\n/g, '\r\n'), e.from.replace(/\r?\n/g, '\n')]
      : [e.from];
    const want = e.count ?? 1;
    const counts = cands.map(f => text.split(f).length - 1);
    let k = counts.indexOf(want === 'all' ? 1 : want);
    if (k < 0) k = counts.findIndex(n => n > 0);
    if (k < 0) k = 0;
    const from = cands[k], n = counts[k];
    const to = from.includes('\r\n') ? e.to.replace(/\r?\n/g, '\r\n') : e.to;
    if (want !== 'all' && n !== want) { fail.push(`#${i} ${e.file}：命中 ${n} 次，要求 ${want} 次 —— ${JSON.stringify(e.from).slice(0, 90)}`); continue; }
    if (n === 0 && e.only !== false) fail.push(`#${i} ${e.file}：没命中 —— ${JSON.stringify(e.from).slice(0, 90)}`);
    else staged.set(e.file, text.split(from).join(to));
  }
  return { staged, fail, touched: [...staged.keys()] };
}

/** 落盘（调用方确认 fail 为空之后再调） */
export function commitEdits(root, staged) {
  for (const [file, text] of staged) writeFileSync(join(root, file), text);
}

/**
 * 读改动清单：`.mjs`/`.js` 走 import（模板字符串里 `\s`、中文、跨行都是原文，
 * 不必像 JSON 那样把反斜杠写成两遍——这一条每年都要咬人一次），`.json` 走 parse。
 * 顶层既接受 `{edits:[…]}` 也接受裸数组，写错形状不再报「读不到 entries」。
 */
export async function loadEdits(specPath) {
  if (/\.(mjs|js)$/.test(specPath)) {
    // Windows 上 `import('E:\\…')` 直接 ERR_UNSUPPORTED_ESM_URL_SCHEME（把 E: 当协议），必须包成 file:// URL
    const { default: raw } = await import(pathToFileURL(resolve(specPath)).href);
    return normalize(raw, specPath);
  }
  return normalize(JSON.parse(readFileSync(specPath, 'utf8')), specPath);
}

function normalize(raw, specPath) {
  const edits = Array.isArray(raw) ? raw : raw?.edits;
  if (!Array.isArray(edits)) throw new Error(`${specPath} 读不出 edits：.mjs 要 \`export default [{file,from,to,count}]\`，.json 要 {"edits":[…]} 或裸数组`);
  return edits;
}
