/**
 * normalize(text)：与 docs/kb/build.mjs 的实现逐字一致。
 * 不一致的后果是 lexicon 的 2492 条 norm_term 永远命中不了，三级判定直接退化到第 3 级烧 token。
 */

const toHalf = (s: string) =>
  s
    .replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/　/g, ' ');

const DOT_PLACEHOLDER = '\u0001';

export function normalize(text: unknown): string {
  let s = toHalf(String(text ?? '')).toLowerCase();
  s = s.replace(/(\d+(?:\.\d+)?)\s*(?:小时|h|hour)(?=\D|$)/g, (_, n: string) => `${Math.round(Number(n) * 60)}min`);
  s = s.replace(/(\d+(?:\.\d+)?)\s*(?:分钟|min|分)(?=\D|$)/g, (_, n: string) => `${Math.round(Number(n))}min`);
  s = s.replace(/(\d+(?:\.\d+)?)\s*(?:公里|km|千米)(?=\D|$)/g, (_: string, n: string) => `${n}km`);
  s = s.replace(/(\d)\.(\d)/g, `$1${DOT_PLACEHOLDER}$2`);
  return s.replace(/[\s\p{P}\p{S}]+/gu, '').split(DOT_PLACEHOLDER).join('.');
}

/** 文本指纹：归一结果挂在这个 hash 上，同一句话全局只归一次（analytics §4.1）。 */
export function textFp(text: string): string {
  const s = normalize(text);
  let h1 = 0x811c9dc5;
  let h2 = 0x1000193;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 + c, 0x85ebca6b) >>> 0;
  }
  return (h1.toString(36) + (h2 >>> 8).toString(36)).slice(0, 12);
}

export function quantile(values: number[], q: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export const median = (values: number[]) => quantile(values, 0.5);

/** 稳定 hash，给 fp_l0 / fp_l1 用（量化后的分桶进 hash，补记 3 分钟不该重写文案）。 */
export function fp(parts: unknown): string {
  return textFp(JSON.stringify(parts));
}

export function tokenize(text: string): string[] {
  const s = normalize(text);
  const out: string[] = [];
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (/[a-z0-9]/.test(ch)) {
      let j = i;
      while (j < s.length && /[a-z0-9]/.test(s[j])) j += 1;
      out.push(s.slice(i, j));
      i = j - 1;
    } else {
      out.push(ch);
      if (i + 1 < s.length) out.push(s.slice(i, i + 2));
    }
  }
  return out;
}

export function jaccard(a: string[], b: string[]): number {
  const sa = new Set(a);
  const sb = new Set(b);
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter += 1;
  return inter / (sa.size + sb.size - inter);
}

export function editSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const m = a.length;
  const n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i += 1) {
    const cur = [i];
    for (let j = 1; j <= n; j += 1) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return 1 - prev[n] / Math.max(m, n);
}

/** PRD §4.4 步 2 的标题相似：token Jaccard ≥ 0.5 或编辑距离归一 ≥ 0.7 */
export function titleSimilar(a: string, b: string): { hit: boolean; score: number } {
  const jac = jaccard(tokenize(a), tokenize(b));
  const lev = editSimilarity(normalize(a), normalize(b));
  return { hit: jac >= 0.5 || lev >= 0.7, score: Math.max(jac, lev) };
}
