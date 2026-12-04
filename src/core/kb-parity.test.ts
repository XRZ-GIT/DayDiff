// 归一化对拍：docs/kb/build.mjs 与 src/core/normalize.ts 必须给出同一个键
// build.mjs 的键已经烧进 dist/kb.json（norm_term），所以「app 侧 normalize(display) === 存储键」
// 就是两侧一致的可执行定义——任何一侧改了单位归一、小数点保护或标点范围，这里立刻红。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { normalize } from './normalize';

const KB_JSON = new URL('../../docs/kb/dist/kb.json', import.meta.url);
const kb = JSON.parse(readFileSync(KB_JSON, 'utf8'));

describe('KB 归一化对拍', () => {
  it('kb.json 存在且规模与 README 一致', () => {
    expect(kb.lexicon.length).toBe(2492);
    expect(kb.aspects.length).toBe(44);
    expect(kb.entities.length).toBe(307);
    expect(kb.vague.length).toBe(30);
    expect(kb.aliases.length).toBeGreaterThan(1100);
  });

  it('每条词条的存储键 = app 侧 normalize(display)', () => {
    const bad: string[][] = [];
    for (const [nt, display] of kb.lexicon) if (normalize(display) !== nt) bad.push([display, nt, normalize(display)]);
    expect(bad.slice(0, 10)).toEqual([]);
  });

  it('别名键幂等：normalize 作用于已归一的键不再变化', () => {
    const byId = new Map(kb.entities.map((e: string[]) => [e[0], e[1]]));
    const bad: string[][] = [];
    for (const [an, , eid] of kb.aliases) {
      if (!byId.has(eid)) bad.push([an, '<无 entity>', String(eid)]);
      else if (normalize(an) !== an) bad.push([an, '<不稳定>', normalize(an)]);
    }
    expect(bad.slice(0, 10)).toEqual([]);
  });

  it('小数点不被吃掉（build.mjs 原 bug 的回归锚）', () => {
    expect(normalize('跑步1.5小时')).toBe('跑步90min');
    expect(normalize('今天1.5个工')).toBe('今天1.5个工');
    expect(normalize('走1.5公里')).toBe('走1.5km');
  });
});
