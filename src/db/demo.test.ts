// 种子的自证：§9「种子数据即首屏」列了 5 条必须存在的东西，这里逐条查，不靠肉眼看截图
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { expandRange } from '../core/routine';
import { addDays, rangeDates, semesterWeek } from '../core/date';
import { all, byIndex, clearAll, count, del, get, put, settingGet } from './db';
import { DEMO_START, DEMO_TODAY, DEMO_VERSION, seedDemo, type DemoStats } from './demo';

const ctx = { anchor_date: '2026-03-02', week_starts_on_monday: 1 as const };
let stats: DemoStats;

beforeAll(async () => {
  await clearAll();
  const r = await seedDemo(true);
  if (r === 'skip') throw new Error('force 模式下不该跳过');
  stats = r;
});

describe('演示通道的两条边界（11-26 自查）', () => {
  // 直接写行，不走 createTask：那条要查词典（loadIndex → fetch），这个文件没装 KB
  const mine = {
    id: 't_mine', title: '我自己排的事', notes: null, state: 'ready' as const, concreteness: 60,
    deliverable: null, first_step: null, estimate_min: 30, due_date: null, routine_id: null, parent_id: null,
    origin: 'manual' as const, shift_count: 0, aspect: null, verb_class: null, text_fp: null, entity: null,
    created_at: 't', updated_at: 't',
  };
  // 后面那个 describe 要拿原始种子读数，测完把自己那条挑出去（库里的 demo 行是同一套确定性数据，重播等价）
  afterAll(async () => { await del('task', mine.id); });

  it('非强制播种不删库：?demo=1 落在已有数据的库上，用户那条还在', async () => {
    await clearAll();
    await put('task', mine);
    const r = await seedDemo(false);
    expect(r).not.toBe('skip');
    expect(await get('task', mine.id)).toBeDefined();
    expect(await count('routine') > 0).toBe(true);
  });

  it('播过一次就只回 skip，不再动库（非强制路径永不删数据）', async () => {
    const before = await count('task');
    expect(await seedDemo(false)).toBe('skip');
    expect(await count('task')).toBe(before);
  });
});

describe('演示种子', () => {
  it('10 个月 × 底图展开，规模像真数据而不是三条示例', () => {
    expect(stats.days).toBe(301);
    expect(rangeDates(DEMO_START, DEMO_TODAY).length).toBe(301);
    expect(stats.routines).toBe(18);   // 17 条按周/月 + 1 条块状日循环（练两天休一天）
    expect(stats.tasks).toBe(16);
    expect(stats.slots / stats.days).toBeGreaterThanOrEqual(2);   // 平均每天 ≥2 格底图，才不像三条示例
    expect(stats.logs / stats.days).toBeGreaterThanOrEqual(1.5);  // 且大多数格子有实录，否则「对账」没东西可对
  });

  it('刷新不重播：第二次 seedDemo 直接 skip，行数不变', async () => {
    const before = await count('plan_slot');
    expect(await seedDemo(false)).toBe('skip');
    expect(await count('plan_slot')).toBe(before);
    expect(await settingGet('demo_seeded')).toBe(String(DEMO_VERSION));
  });

  it('单双周真的生效：高数 B 只在单周出现', async () => {
    const routines = await all('routine');
    const gs = routines.filter(r => r.title === '高等数学 B' && r.start_date === '2026-09-01');
    const hit: string[] = [];
    for (const r of gs) for (const d of rangeDates('2026-09-07', '2026-11-20')) {
      if (expandRange([r], [d], ctx).get(d)!.length) hit.push(d);
    }
    expect(hit.every(d => semesterWeek(d, ctx.anchor_date) % 2 === 1)).toBe(true);   // parity='odd'
    expect(hit.length).toBeGreaterThan(10);
  });

  it('国庆整段停开：10-01~10-07 一条课都没有', async () => {
    const routines = await all('routine');
    const dates = rangeDates('2026-10-01', '2026-10-07');
    const inst = [...expandRange(routines, dates, ctx).values()].flat();
    expect(inst.filter(i => i.category === 'class').length).toBe(0);
  });

  it('调课走 move_dates：11-09 没有高数，11-10 有且标了来源日', async () => {
    const routines = await all('routine');
    const gs = routines.find(r => r.title === '高等数学 B' && r.start_date === '2026-09-01')!;
    expect(expandRange([gs], ['2026-11-09'], ctx).get('2026-11-09')!.length).toBe(0);
    const moved = expandRange([gs], ['2026-11-10'], ctx).get('2026-11-10')!;
    expect(moved.length).toBe(1);
    expect(moved[0].moved_from).toBe('2026-11-09');
  });

  it('11-22 的计划外黑洞在库里（210min，无 task 无 routine）', async () => {
    const logs = await byIndex('log_entry', 'by_date', '2026-11-22');
    const hole = logs.find(l => l.minutes === 210 && !l.task_id && !l.routine_id);
    expect(hole?.note).toContain('搬宿舍');
  });

  it('竞赛报名排了 3 次、顺延 2 次——S2「一直没完成」的靶子', async () => {
    const tasks = await all('task');
    const sig = tasks.find(t => t.title === '竞赛报名材料')!;
    expect(sig.shift_count).toBe(2);
    expect(sig.state).toBe('ready');
    const slots = await byIndex('plan_slot', 'by_task', sig.id);
    expect(slots.length).toBe(4);   // 过去三周 3 次 + 今天 1 次
    expect((await get('task', (await all('task')).find(t => t.state === 'vague')!.id))!.concreteness).toBeLessThan(75);
  });

  it('昨天留了 5 条待判、已判 2 条（含 1 条不计入）——闸门 0 的现场', async () => {
    const y = await byIndex('plan_slot', 'by_date', addDays(DEMO_TODAY, -1));
    const manual = y.filter(s => s.source === 'manual');
    expect(manual.length).toBe(5);
    const outs = (await all('outcome')).filter(o => o.date === addDays(DEMO_TODAY, -1));
    expect(outs.map(o => o.state).sort()).toEqual(['done', 'excluded']);
    expect(outs.every(o => o.decided_by === 'user')).toBe(true);
  });

  it('uq_key 唯一索引真的在建（同一天同时段同事务不重复）', async () => {
    const slots = await all('plan_slot');
    expect(new Set(slots.map(s => s.uq_key)).size).toBe(slots.length);
  });
});
