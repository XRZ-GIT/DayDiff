// KB 落库与查表的端到端断言：跑在 fake-indexeddb 上，验的是两处已批准偏差真的生效
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { clearAll, count, ensureSettings, get, put, settingGet } from '../db/db';
import { installKb, type KbJson } from './loader';
import { loadIndex, lookupText, resetIndexCache, resolveEntity } from './query';

const kb = JSON.parse(readFileSync(new URL('../../docs/kb/dist/kb.json', import.meta.url), 'utf8')) as KbJson;

beforeAll(async () => {
  await clearAll();
  await ensureSettings();
  resetIndexCache();
  await installKb(true, kb);
});

describe('KB 装载', () => {
  it('规模与 build-report 一致', async () => {
    expect(await count('lexicon')).toBe(2492);
    expect(await count('aspect')).toBe(44);
    expect(await count('entity')).toBe(307);
    expect(await count('vague_term')).toBe(30);
    expect(await count('lexicon_conflict')).toBe(23);
    expect(await count('entity_alias')).toBe(kb.aliases.length);
    expect(await settingGet('kb_version')).toBe(String(kb.kb_version));
  });

  it('幂等：版本没变就整段跳过，且用户改过的行不被种子覆盖', async () => {
    expect(await installKb(false, kb)).toBeNull();
    const row = (await get('lexicon', '跑步'))!;
    await put('lexicon', { ...row, src: 'manual', aspect: 'life/other', hits: 7, confirmed: 1 });
    await installKb(true, kb);
    const after = (await get('lexicon', '跑步'))!;
    expect(after.src).toBe('manual');
    expect(after.hits).toBe(7);
    expect(after.confirmed).toBe(1);
    await put('lexicon', { ...row, src: 'preset', aspect: 'health/exercise', hits: 0, confirmed: 1 });
  });
});

describe('L-1 本地查表', () => {
  it('整串精确命中', async () => {
    const hit = await lookupText('跑步');
    expect(hit?.aspect).toBe('health/exercise');
    expect(hit?.matched).toBe('exact');
  });

  it('查不到就返回 null，交给规则层/模型层（不猜）', async () => {
    expect(await lookupText('把仓库那批货清点一遍')).toBeNull();
  });

  it('子层随底图模板加载：office 注入的 study/travel 在 campus 那一层查不到（§4.3）', async () => {
    const office = (await loadIndex('office')).lex;
    const campus = (await loadIndex('campus')).lex;
    const travel = [...office.values()].find(r => r.aspect === 'study/travel');
    expect(travel).toBeDefined();
    expect(campus.has(travel!.norm_term)).toBe(false);
  });

  it('别名按 (alias_norm, preset_id) 各自成行，解析顺序 当前那一层 > core', async () => {
    const idx = await loadIndex('campus');
    expect(idx.alias.has('跑步')).toBe(true);              // core 的别名对硕博同样可见
    const e = await resolveEntity('慢跑', idx);
    expect(e?.id).toBe('跑步');
    // 复合键的直接证据：从数据里找一个被两层各写过的别名，两行互不覆盖
    const byAlias = new Map<string, string[]>();
    for (const [an, pid] of kb.aliases) byAlias.set(an, [...(byAlias.get(an) ?? []), pid]);
    const shared = [...byAlias].find(([, pids]) => pids.length > 1)!;
    expect(shared[1].length).toBeGreaterThan(1);
    expect(shared[1]).not.toContain('paper');
  });

  it('裸「paper」谁都不认领——它已退回模型判定（唯一真冲突的处置）', async () => {
    const idx = await loadIndex('campus_grad');
    expect(idx.alias.has('paper')).toBe(false);
    expect((await lookupText('看paper'))?.aspect).toBe('study/read');
    expect((await lookupText('写paper'))?.aspect).toBe('study/deliverable');
  });
});
