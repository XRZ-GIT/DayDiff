// 具象度评分自证（PRD §4.7：三维各 30 ＋ 估时加分 10，门槛 75）。词表与 vague_terms 都读真 kb，不在测试里另写一份。
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ConcreteInput } from './concrete';
import { CONCRETE, GAP_LABEL, checklist, isPlannable, scoreConcrete, splitPlan } from './concrete';

const kb = JSON.parse(readFileSync(new URL('../../docs/kb/dist/kb.json', import.meta.url), 'utf8'));
const VERBS: string[] = kb.verbs.list;
const vagueRow = (term: string) => {
  const row = kb.vague.find((v: string[]) => v[0] === term);
  return row ? { missing: row[1] as string[], concreteness_max: row[3] as number } : null;
};

const ok: ConcreteInput = {
  title: '写完高数第三章 12 题', deliverable: '12 题写完拍照上传', estimate_min: 60,
  first_step: '打开讲义第 3 章例 5', verbs: VERBS, lexicon: { verb_class: 'produce', entity: '高数作业' },
};
const score = (o: Partial<ConcreteInput>) => scoreConcrete({ ...ok, ...o });

describe('满分与门槛', () => {
  it('四项齐全 → 100 分，可进今日计划', () => {
    const r = score({});
    expect(r).toMatchObject({ score: 100, missing: [], capped: false, plannable: true, is_vague: false });
    expect(isPlannable(r.score)).toBe(true);
    expect(CONCRETE.gate).toBe(75);
  });
  it('交付物缺完成定义 → 掉到 70，排不进今天（三维各 30，缺一项就过不了 75）', () => {
    const r = score({ deliverable: '一些笔记' });
    expect(r.missing).toEqual(['deliverable']);
    expect(r.score).toBe(70);
    expect(r.plannable).toBe(false);
  });
  it('不写估时也能排进去：开会这种事事先不知道要开多久（11-24 用户口径）', () => {
    const r = score({ estimate_min: null });
    expect(r.score).toBe(90);
    expect(r.plannable).toBe(true);
    expect(r.missing).toEqual([]);
    expect(r.has_estimate).toBe(false);
  });
});

describe('条件 1：动作动词开头', () => {
  it('万能动词开头又没宾语 → 判 0，且封顶在 50（否则「搞一下」能排进今天）', () => {
    for (const t of ['搞一下', '弄点', '处理', '整一下']) {
      const r = score({ title: t, lexicon: { verb_class: null, entity: null } });
      expect(r.missing, t).toContain('verb');
      expect(r.score, t).toBeLessThanOrEqual(CONCRETE.soft);
      expect(r.plannable, t).toBe(false);
      expect(r.is_vague).toBe(true);
    }
  });
  it('同一个万能动词带上了宾语就算说清', () => {
    const r = score({ title: '搞定报名表 PDF' });
    expect(r.missing).toEqual([]);
    expect(r.score).toBe(100);
  });
  it('纯名词堆砌（短且查不到表）→ 动作这一维记 0', () => {
    const r = score({ title: '复试资料', lexicon: null });
    expect(r.missing).toContain('verb');
    expect(r.plannable).toBe(false);
  });
  it('命中 vague_terms 的「有动词没宾语」同样挡住条件 1', () => {
    const r = score({ title: '跟进一下', vague: vagueRow('跟进一下') ?? { missing: ['object'], concreteness_max: 50 } });
    expect(r.missing).toContain('object');
    expect(r.score).toBeLessThanOrEqual(CONCRETE.soft);
  });
});

describe('条件 2/3/4', () => {
  it('没写交付物 → 缺交付物', () => {
    const r = score({ deliverable: null });
    expect(r.missing).toEqual(['deliverable']);
    expect(r.notes.deliverable).toContain('没写');
  });
  it('估时不再是一道缺口：没写只丢加分，超 120 只提示拆，不拦排期', () => {
    expect(score({ estimate_min: null }).missing).toEqual([]);
    expect(score({ estimate_min: 0 }).missing).toEqual([]);
    const big = score({ estimate_min: 180 });
    expect(big.missing).toEqual([]);
    expect(big.notes.estimate).toContain('拆');
    expect(big.score).toBe(90);
    expect(big.plannable).toBe(true);
  });
  it('没写第一步 → 缺第一步；长得离谱的第一步也不算（2 分钟开不了头）', () => {
    expect(score({ first_step: null }).missing).toEqual(['first_step']);
    expect(score({ first_step: ''.padEnd(31, '把') }).missing).toEqual(['first_step']);
  });
});

describe('vague_terms 的天花板', () => {
  it('「有点事」即使补齐其余三项也出不了 25 分', () => {
    const r = score({ title: '有点事', vague: vagueRow('有点事') });
    expect(r.score).toBeLessThanOrEqual(25);
    expect(r.capped).toBe(true);
    expect(r.plannable).toBe(false);
  });
});

describe('检查清单（ConcretenessRing 的数据）', () => {
  it('三维在前、估时垫底并标成可跳过，缺项给原因，未缺项给追问', () => {
    const r = score({ deliverable: null, estimate_min: 200 });
    const rows = checklist(r);
    expect(rows.map(x => x.label)).toEqual(['动作', '交付物', '第一步', '打算花多久']);
    expect(rows.map(x => x.optional)).toEqual([false, false, false, true]);
    expect(rows.find(x => x.key === 'deliverable')).toMatchObject({ ok: false, hint: '没写做完算哪个样子' });
    expect(rows.find(x => x.key === 'verb')).toMatchObject({ ok: true, hint: '这件事开头那个动作是什么？' });
    expect(rows.find(x => x.key === 'estimate')).toMatchObject({ ok: false });
    expect(GAP_LABEL.estimate).toBe('打算花多久');
  });
});

describe('拆小（task.split 的规则版）', () => {
  it('180 分钟按 30 分钟一段拆成 6 段', () => {
    expect(splitPlan(180, 30)).toEqual({ n: 6, each: 30 });
  });
  it('45 分钟拆 2 段，各 23 分钟；不足一段就不拆', () => {
    expect(splitPlan(45, 30)).toEqual({ n: 2, each: 23 });
    expect(splitPlan(20, 30)).toEqual({ n: 1, each: 20 });
  });
});
