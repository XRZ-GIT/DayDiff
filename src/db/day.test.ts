/**
 * 今日页的读与写（day.ts）。断言全部用真种子，图上的数字必须和账对得上（design §9）。
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { addDays, dayKeyFor, parseHM, toHM } from '../core/date';
import { DEMO_TODAY } from './demo';
import {
  cancelInstance, commitQuickLog, dayView, demoteSlot, dropTask, editLog, exactPlannedTask, fillGap, nameSlot, plannedTaskChoices, promoteSlot, purgeSlot, quickDraft, quickLogTiming,
  nextScheduledBlock, overduePlanChecks, recordListLog, shiftSlotToDate, startTimer, stepSlot, stopTimer, timerState,
} from './day';
import { all, asSlot, get, put, settingSet } from './db';
import { confirmDay, openLoops, pendingRulings, previewDay, recentMissCounts, reportItems, rolloverYesterday, ruleOutcome, settleDay } from './diff';
import { createTask, planNewTask, planTask, setPlanPriority } from './task';
import { seedFresh } from './testutil';
import { parseRoutineNL } from './routine';

const Y = addDays(DEMO_TODAY, -1);
const TOMORROW = addDays(DEMO_TODAY, 1);

beforeAll(async () => { await seedFresh(); });

const kindOf = (v: Awaited<ReturnType<typeof dayView>>, kind: string) => v.blocks.filter(b => b.kind === kind);

it('结账把明确没做与没做完的任务续排到次日，并保留原结果和实录', async () => {
  const day = '2028-01-10', next = addDays(day, 1);
  const partial = (await planNewTask({ title: '改研究摘要' }, day, { start_time: '10:00', end_time: '11:00', priority: 'must' })).slot!;
  const missed = (await planNewTask({ title: '核对下季度预算' }, day)).slot!;
  const unknown = (await planNewTask({ title: '整理书架' }, day)).slot!;
  const excluded = (await planNewTask({ title: '作废的统计' }, day)).slot!;
  const done = (await planNewTask({ title: '打印申报材料' }, day)).slot!;
  const scheduled = (await planNewTask({ title: '确认签字页' }, day)).slot!;
  const existing = (await planTask(scheduled.task_id!, next, { start_time: '14:00', end_time: '15:00' })).slot!;
  const duplicate = (await planTask(partial.task_id!, day, { start_time: '14:00', end_time: '15:00' })).slot!;
  const recording = await commitQuickLog({ date: day, text: '对初稿的现场录音', task_id: null,
    start_min: 600, end_min: 625, minutes: 25 });
  for (const [slot, state] of [[partial, 'partial'], [missed, 'missed'], [excluded, 'excluded'],
    [done, 'done'], [scheduled, 'missed'], [duplicate, 'partial']] as const) {
    await ruleOutcome({ plan_slot_id: slot.id, task_id: slot.task_id, date: day, state });
  }
  const [first, second] = await Promise.all([confirmDay(day, day), confirmDay(day, day)]);
  const carry = first.rollover ?? second.rollover;
  expect(carry).toMatchObject({ date: next, count: 2 });
  expect([first, second].filter(result => !!result.rollover)).toHaveLength(1);
  expect(await get('task', partial.task_id!)).toMatchObject({ shift_count: 1 });
  const target = await dayView(next, next);
  expect(target.list_rows.map(row => row.slot.task_id).sort()).toEqual([partial.task_id, missed.task_id].sort());
  const continuation = target.list_rows.find(row => row.slot.task_id === partial.task_id)!;
  expect(continuation.slot).toMatchObject({ priority: 'must', start_time: null, end_time: null });
  expect(kindOf(target, 'plan').some(block => block.id === existing.id)).toBe(true);
  expect((await openLoops(next, 200)).some(row => row.slot_id === missed.id)).toBe(false);

  const archived = await previewDay(day);
  expect(archived.items.find(row => row.plan_slot_id === partial.id))
    .toMatchObject({ bucket: 'partial', shifted_to: next, actual_min: 25, log_ids: [recording.log.id] });
  expect(archived.items.find(row => row.plan_slot_id === missed.id)).toMatchObject({ bucket: 'missed', shifted_to: next });
  expect(archived.items.find(row => row.plan_slot_id === unknown.id)).toMatchObject({ bucket: 'unknown' });
  expect(archived.items.find(row => row.plan_slot_id === done.id)?.shifted_to).toBeUndefined();
  expect(archived.items.find(row => row.plan_slot_id === excluded.id)?.shifted_to).toBeUndefined();
  expect(reportItems((await get('diff_report', day))!).items.find(row => row.plan_slot_id === duplicate.id)?.shifted_to).toBe(next);

  await carry!.revert();
  expect((await dayView(next, next)).list_rows).toEqual([]);
  expect(await get('task', partial.task_id!)).toMatchObject({ shift_count: 0 });
  expect((await get('diff_report', day))?.confirmed_at).toBe(first.report.confirmed_at);
  expect((await confirmDay(day, next)).rollover).toBeUndefined();
});

it('已有的昨日账只补一次，目标日已结账时保留历史结果', async () => {
  const day = '2028-01-20', next = addDays(day, 1);
  const slot = (await planNewTask({ title: '旧版账本里留下的注册事项' }, day)).slot!;
  await ruleOutcome({ plan_slot_id: slot.id, task_id: slot.task_id, date: day, state: 'missed' });
  await settleDay(day, { confirm: true });
  expect(await rolloverYesterday(next)).toMatchObject({ date: next, count: 1 });
  expect(await rolloverYesterday(next)).toBeUndefined();
  const closed = '2028-02-10', tomorrow = addDays(closed, 1);
  const lateSlot = (await planNewTask({ title: '补交核验表' }, closed)).slot!;
  await ruleOutcome({ plan_slot_id: lateSlot.id, task_id: lateSlot.task_id, date: closed, state: 'partial' });
  await settleDay(tomorrow, { confirm: true });
  expect((await confirmDay(closed, closed)).rollover).toBeUndefined();
  expect((await get('plan_slot', lateSlot.id))?.shifted_to_date).toBeUndefined();
  expect((await previewDay(closed)).items.find(row => row.plan_slot_id === lateSlot.id)?.bucket).toBe('partial');
});

it('重要度随单次排期保存，顺延保留，修改可撤销，结账后锁定', async () => {
  const date = '2027-08-01';
  const slot = (await planNewTask({ title: '续办证件' }, date, { priority: 'must' })).slot!;
  const shifted = (await shiftSlotToDate(slot.id, addDays(date, 1)))!.copy;
  expect(shifted.priority).toBe('must');
  const undo = await setPlanPriority(shifted.id, 'important');
  expect((await get('plan_slot', shifted.id))?.priority).toBe('important');
  expect((await get('plan_slot', slot.id))?.priority).toBe('must');
  await undo!();
  expect((await get('plan_slot', shifted.id))?.priority).toBe('must');
  await settleDay(shifted.date, { confirm: true });
  expect(await setPlanPriority(shifted.id, 'normal')).toBeNull();
});

it('反复没做按不同账本日计数，未确认不计，做成后清零', async () => {
  const start = '2027-09-01';
  const id = 'miss-count-task';
  const first = (await planNewTask({ id, title: '寄还借阅资料' }, start)).slot!;
  const sameDay = (await planTask(id, start, { start_time: '18:30' })).slot!;
  const second = (await planTask(id, addDays(start, 1))).slot!;
  await planTask(id, addDays(start, 2));
  const done = (await planTask(id, addDays(start, 3))).slot!;
  for (const slot of [first, sameDay, second]) {
    await ruleOutcome({ plan_slot_id: slot.id, task_id: id, date: slot.date, state: 'missed' });
  }
  expect((await recentMissCounts(second.date)).has(id)).toBe(false);
  expect((await recentMissCounts(done.date)).get(id)).toBe(2);
  await ruleOutcome({ plan_slot_id: done.id, task_id: id, date: done.date, state: 'done' });
  expect((await recentMissCounts(addDays(done.date, 1))).has(id)).toBe(false);
});

describe('dayView：底图 + 计划 + 实录拼成一条轴', () => {
  it('逾时提醒区分开始点与结束点，跨零点按同一本账，并跳过已确认的事项', async () => {
    const date = '2029-04-14';
    const schedule = async (title: string, start_time: string | null, end_time: string | null = null) =>
      (await planNewTask({ title }, date, { start_time, end_time })).slot!;
    const anchor = await schedule('确认发货地址', '23:30');
    const crossing = await schedule('整理会议记录', '23:45', '00:30');
    const later = await schedule('检查运行日志', '01:00');
    const done = await schedule('提交审核材料', '22:00', '22:30');
    const freely = await schedule('查阅盖章要求', null);
    const fixtureIds = [anchor.id, crossing.id, later.id, done.id, freely.id];
    await ruleOutcome({ plan_slot_id: done.id, date, task_id: done.task_id, state: 'done' });
    const beforeEnd = new Date(2029, 3, 15, 0, 29);
    const view = await dayView(date, date, beforeEnd);
    const ids = (day: typeof view, clock: Date) => overduePlanChecks(day, clock).map(row => row.slot.id).filter(id => fixtureIds.includes(id));
    expect(ids(view, beforeEnd)).toEqual([anchor.id]);
    expect(ids(view, new Date(2029, 3, 15, 0, 30))).toEqual([crossing.id, anchor.id]);
    expect(ids(view, new Date(2029, 3, 15, 1, 0))).toEqual([later.id, crossing.id, anchor.id]);
    expect(overduePlanChecks(view, new Date(2029, 3, 15, 4, 0))).toEqual([]);

    await ruleOutcome({ plan_slot_id: crossing.id, date, task_id: crossing.task_id, state: 'partial' });
    const updated = await dayView(date, date, beforeEnd);
    expect(ids(updated, new Date(2029, 3, 15, 0, 30))).toEqual([anchor.id]);
    expect(pendingRulings(await previewDay(date), { includeInferredMisses: true }).flatMap(item =>
      item.plan_slot_id && fixtureIds.includes(item.plan_slot_id) ? [item.plan_slot_id] : []).sort())
      .toEqual([anchor.id, freely.id, later.id].sort());
  });

  it('今天还没开始的自主日常保留在接下来，未记录时直到结账才自动判没做', async () => {
    const date = '2027-10-03';
    const evening = parseRoutineNL('每天 19:00 健身 60 分钟', date).draft!;
    const overnight = parseRoutineNL('每天 01:00 阅读 30 分钟', date).draft!;
    await put('routine', { ...evening, end_date: date });
    await put('routine', { ...overnight, end_date: date });
    const morning = await dayView(date, date, new Date(2027, 9, 3, 8));
    expect(nextScheduledBlock(morning)).toMatchObject({ title: '健身', pendingRoutine: '待开始', item: { bucket: 'unknown' } });
    const night = await dayView(date, date, new Date(2027, 9, 4, 0, 30));
    expect(night.blocks.find(block => block.title === '健身')).toMatchObject({ pendingRoutine: '待记录', item: { bucket: 'unknown' } });
    expect(nextScheduledBlock(night)).toMatchObject({ title: '阅读', pendingRoutine: '待开始' });
    const { result } = await settleDay(date, { confirm: true });
    expect(result.items.map(item => item.bucket)).toEqual(['missed', 'missed']);
  });

  it('过零点没到日切点：开着的那本叫今晚，日历那天不许再叫明天', async () => {
    const night = new Date(2026, 10, 27, 0, 30);      // 墙上已是 11-27，4 点日切的账本还停 11-26
    const open = await dayView('2026-11-26', '2026-11-26', night);
    const next = await dayView('2026-11-27', '2026-11-26', night);
    expect([open.label, open.overnight, open.is_today]).toEqual(['今晚', true, true]);
    expect([next.label, next.is_today, next.is_future]).toEqual(['今天', false, true]);
    expect(next.now_min).toBeNull();
  });

  it('没跨零点时词照旧，且 now_min 只给开着的那本', async () => {
    const noon = new Date(2026, 10, 26, 12, 0);
    const v = await dayView('2026-11-26', '2026-11-26', noon);
    expect([v.label, v.overnight, v.now_min]).toEqual(['今天', false, 720]);
  });

  it('底图来自展开规则，不是库里写死的格子', async () => {
    const v = await dayView(DEMO_TODAY, DEMO_TODAY);
    const base = kindOf(v, 'baseline');
    expect(base.length).toBeGreaterThan(0);
    expect(base.every(b => b.id.startsWith('base:' + DEMO_TODAY + ':'))).toBe(true);
    expect(base.map(b => b.title)).toContain('通勤（宿舍→教学楼）');
    // 「这次停开」要有可点的入口：块上带得回 routine 的 id
    expect(base.every(b => b.id.split(':')[2] !== '')).toBe(true);
  });

  it('上课/通勤的实录并进底图那一格，不再另画一块：轴与对账同一个口径', async () => {
    const v = await dayView(DEMO_TODAY, DEMO_TODAY);
    const base = kindOf(v, 'baseline');
    const withLogs = base.filter(b => (b.logs ?? []).some(l => l.routine_id && !l.task_id));
    expect(withLogs.length).toBeGreaterThan(0);
    // 同一段时间画两块是「互相压」的根因：并进来之后就不该再有独立的底图实录块
    expect(v.blocks.filter(b => b.kind === 'actual' && b.log?.routine_id && !b.log.task_id)).toHaveLength(0);
    expect(withLogs.every(b => !b.log)).toBe(true);
    expect(kindOf(v, 'unplanned').every(b => !(b.log?.routine_id && !b.log.task_id))).toBe(true);
  });

  it('计划不吃掉可计划额度，超载线读的是计划/空隙', async () => {
    const v = await dayView(DEMO_TODAY, DEMO_TODAY);
    expect(v.free_min).toBeGreaterThan(0);
    expect(v.load).toBeCloseTo(v.planned_min / v.free_min, 5);
    // 底图与实录占掉的时间不再是空隙：空隙总和一定小于显示窗口
    const win = v.axis.to_min - v.axis.from_min;
    expect(v.free_min).toBeLessThan(win);
  });

  it('窄过一格的空隙不画入口，但照样算额度', async () => {
    const v = await dayView(Y, DEMO_TODAY);
    expect(v.axis.draw_gaps.every(g => g.min >= 15)).toBe(true);
    // 计划可以把一段额度切成几段（段数会变多），但画布上的空隙必须真落在额度空隙里、且不许凭空多出不属于任何空隙的时间
    const inside = (g: { start: number; end: number }) => v.axis.gaps.some(q => g.start >= q.start && g.end <= q.end);
    expect(v.axis.draw_gaps.every(inside)).toBe(true);
    const drawn = v.axis.draw_gaps.reduce((s, g) => s + g.min, 0);
    expect(drawn).toBeLessThanOrEqual(v.axis.free_min);
  });

  it('额度被每日上限截一刀时要标出来（用户得知道 550 变成了 360）', async () => {
    const v = await dayView(DEMO_TODAY, DEMO_TODAY);
    expect(v.capacity_min).toBeLessThanOrEqual(v.free_min);
    if (v.capacity_capped) expect(v.capacity_min).toBeLessThan(v.free_min);
  });

  it('历史日只读、未来日可排；只有今天有 now', async () => {
    const [past, today, next] = await Promise.all([dayView(Y, DEMO_TODAY), dayView(DEMO_TODAY, DEMO_TODAY), dayView(TOMORROW, DEMO_TODAY)]);
    expect([past.editable, today.editable, next.editable]).toEqual([false, true, true]);
    expect(today.is_today).toBe(true);
    expect(today.now_min).not.toBeNull();
    expect(next.now_min).toBeNull();
  });

  it('这天有名字：标题与文案读 label，未来日单独标出来', async () => {
    const [past, today, next] = await Promise.all([
      dayView(Y, DEMO_TODAY), dayView(DEMO_TODAY, DEMO_TODAY), dayView(TOMORROW, DEMO_TODAY),
    ]);
    expect([past.label, today.label, next.label]).toEqual(['昨天', '今天', '明天']);
    expect([past.is_future, today.is_future, next.is_future]).toEqual([false, false, true]);
  });

  it('明天照常有空隙可排，排进去的格子撤销后消失（PRD §5：未来日可规划）', async () => {
    const v = await dayView(TOMORROW, DEMO_TODAY);
    expect(v.timer).toBeNull();
    expect(v.axis.draw_gaps.length).toBeGreaterThan(0);
    const gap = v.axis.draw_gaps[0];
    const task = (await all('task')).find(t => t.concreteness >= 100)!;
    const f = await fillGap(TOMORROW, gap.start, task.id, task.estimate_min);
    expect(f).not.toBeNull();
    const after = await dayView(TOMORROW, DEMO_TODAY);
    expect(after.blocks.some(b => b.id === f!.slot.id)).toBe(true);
    expect(after.editable && after.is_future).toBe(true);
    await f!.revert();
    expect((await dayView(TOMORROW, DEMO_TODAY)).blocks.some(b => b.id === f!.slot.id)).toBe(false);
  });

  it('空隙不替用户编时长：不填 minutes 就是钉在钟点上的 anchor', async () => {
    const v = await dayView(TOMORROW, DEMO_TODAY);
    const gap = v.axis.draw_gaps[0];
    const task = (await all('task')).find(t => t.concreteness >= 100)!;
    const f = await fillGap(TOMORROW, gap.start, task.id, null);
    const row = await get('plan_slot', f!.slot.id);
    expect([row!.planned_mode, row!.start_time, row!.end_time, row!.minutes]).toEqual(['anchor', toHM(gap.start), null, null]);
    // anchor 不进轴（没有区间可画），但必须在「没占时间格」那一列看得见、删得掉
    const after = await dayView(TOMORROW, DEMO_TODAY);
    expect(after.blocks.some(b => b.id === row!.id)).toBe(false);
    expect(after.list_rows.some(r => r.slot.id === row!.id)).toBe(true);
    await f!.revert();
    expect((await dayView(TOMORROW, DEMO_TODAY)).list_rows.some(r => r.slot.id === row!.id)).toBe(false);
  });

  it('具象度不够的事务也能从空隙排进去（11-24：录入不设硬性门槛）', async () => {
    const v = await dayView(TOMORROW, DEMO_TODAY);
    const gap = v.axis.draw_gaps[0];
    const loose = (await all('task')).find(t => t.state === 'vague')!;
    const got = await fillGap(TOMORROW, gap.start, loose.id, 30);
    expect(got).not.toBeNull();
  });

  it('散了吧：给 anchor 记一次时长，只多一条实录，计划格不会被回填上结束时间', async () => {
    const v = await dayView(DEMO_TODAY, DEMO_TODAY);
    const row = v.list_rows.find(r => r.slot.planned_mode === 'anchor');
    expect(row, '种子里要有一格 anchor 示范').toBeTruthy();
    const at = parseHM(row!.slot.start_time!);
    const r = await commitQuickLog({
      date: DEMO_TODAY, text: row!.task?.title ?? '', start_min: at, end_min: at + 70, minutes: 70, task_id: row!.slot.task_id,
    });
    const after = await get('plan_slot', row!.slot.id);
    expect([after!.start_time, after!.end_time, after!.minutes]).toEqual([row!.slot.start_time, null, null]);
    const v2 = await dayView(DEMO_TODAY, DEMO_TODAY);
    const row2 = v2.list_rows.find(x => x.slot.id === row!.slot.id)!;
    expect(row2.item?.actual_min).toBe(70);
    expect(row2.item?.est_missing).toBe(true);
    await r.revert();
    expect((await dayView(DEMO_TODAY, DEMO_TODAY)).list_rows.find(x => x.slot.id === row!.slot.id)!.item?.actual_min).toBe(0);
  });

  it('没写时段的实录落在 timeless：不进轴，但看得见才删得掉', async () => {
    const before = (await dayView(DEMO_TODAY, DEMO_TODAY)).timeless.length;
    const r = await commitQuickLog({ date: DEMO_TODAY, text: '回导师消息', start_min: null, end_min: null, minutes: 12, task_id: null });
    const v = await dayView(DEMO_TODAY, DEMO_TODAY);
    expect(v.timeless.length).toBe(before + 1);
    expect(v.blocks.some(b => b.id === r.log.id)).toBe(false);
    expect(v.timeless.some(b => b.id === r.log.id && b.log?.id === r.log.id)).toBe(true);
    await r.revert();
    expect((await dayView(DEMO_TODAY, DEMO_TODAY)).timeless.length).toBe(before);
  });

  it('删掉这一格只动 plan_slot：实录一条不少，撤销把格子放回来', async () => {
    const v0 = await dayView(DEMO_TODAY, DEMO_TODAY);
    const plan = kindOf(v0, 'plan')[0];
    expect(plan).toBeTruthy();
    const logCnt = (v: Awaited<ReturnType<typeof dayView>>) =>
      v.blocks.reduce((s, b) => s + (b.logs?.length ?? 0) + (b.log ? 1 : 0), 0) + v.timeless.length;
    const logs = logCnt(v0);
    const r = await purgeSlot(plan.id);
    const v1 = await dayView(DEMO_TODAY, DEMO_TODAY);
    expect(v1.blocks.some(b => b.id === plan.id)).toBe(false);
    expect(logCnt(v1)).toBe(logs);
    await r!.revert();
    expect((await dayView(DEMO_TODAY, DEMO_TODAY)).blocks.some(b => b.id === plan.id)).toBe(true);
  });

  it('闸门 0 在昨天成立：记录可信度不到 0.6，分数就不给', async () => {
    const v = await dayView(Y, DEMO_TODAY);
    expect(v.metrics.record_trust).toBeLessThan(0.6);
    expect(v.metrics.score).toBeNull();
    expect(v.metrics.score_gate).toBe('low_trust');
    expect(v.unknown_cnt).toBeGreaterThan(0);
  });

  it('一格一条：计划块挂着自己的对账结果，对上计划的实录回到那块计划上', async () => {
    const v = await dayView(DEMO_TODAY, DEMO_TODAY);
    expect(kindOf(v, 'plan').every(b => b.item !== undefined)).toBe(true);
    expect(kindOf(v, 'unplanned').every(b => b.log && !b.item)).toBe(true);
    const y = await dayView(Y, DEMO_TODAY);
    expect(y.blocks.filter(b => b.kind === 'plan' && (b.logs?.length ?? 0) > 0).length).toBeGreaterThan(0);
    // 全局不变式：一条实录在整根轴上只出现一次（出现两次就是重影，也就是用户说的「互相覆盖」）
    for (const d of [v, y]) {
      const ids = d.blocks.flatMap(b => [b.log?.id, ...(b.logs ?? []).map(l => l.id)].filter(Boolean) as string[]);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  it('同一件事排了两层也不会重影：时段相同的底图只画一次', async () => {
    const v = await dayView(DEMO_TODAY, DEMO_TODAY);
    const keys = kindOf(v, 'baseline').map(b => b.start + '-' + b.end);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('今日页的写入：每笔都留得下回去的路', () => {
  it('补记一条计划外，撤销之后待判数回到原样', async () => {
    const before = (await previewDay(DEMO_TODAY)).unplanned.length;
    const r = await commitQuickLog({ date: DEMO_TODAY, text: '帮室友修电脑', start_min: 840, end_min: 870, minutes: 30, task_id: null });
    expect([r.log.start_time, r.log.end_time, r.log.note]).toEqual(['14:00', '14:30', '帮室友修电脑']);
    expect(r.log.late_entry).toBe(1);
    expect((await previewDay(DEMO_TODAY)).unplanned.length).toBe(before + 1);
    await r.revert();
    expect((await previewDay(DEMO_TODAY)).unplanned.length).toBe(before);
    expect(await get('log_entry', r.log.id)).toBeUndefined();
  });

  it('只说时长不说落点的补记，时段留空但要记上分钟', async () => {
    const r = await commitQuickLog({ date: TOMORROW, text: '看了会儿书', start_min: null, end_min: null, minutes: 25, task_id: null });
    expect([r.log.start_time, r.log.end_time, r.log.minutes]).toEqual([null, null, 25]);
    await r.revert();
  });

  it('计时器：停止即入账，不再弹确认，且不留活动状态', async () => {
    const v = await dayView(DEMO_TODAY, DEMO_TODAY);
    const plan = kindOf(v, 'plan')[0];
    const st = await startTimer(plan.id!);
    expect(st?.title).toBe(plan.title);
    const running = await dayView(dayKeyFor(new Date(), 4), DEMO_TODAY);
    expect(running.timer?.slot_id).toBe(plan.id);
    const done = await stopTimer();
    expect(done!.minutes).toBeGreaterThanOrEqual(1);
    expect(done!.log.date).toBe(st?.date);
    expect(done!.log.task_id).toBe(plan.task_id);
    expect(await timerState()).toBeNull();
    await done!.revert();
  });

  it('计时跨过日切仍记进开始时的账本，同一计时只能停一次', async () => {
    const plan = kindOf(await dayView(DEMO_TODAY, DEMO_TODAY), 'plan')[0];
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(2026, 10, 28, 3, 55));
      const started = await startTimer(plan.id);
      expect(started?.date).toBe('2026-11-27');
      expect(await startTimer(plan.id)).toBeNull();
      vi.setSystemTime(new Date(2026, 10, 28, 4, 10));
      const [a, b] = await Promise.all([stopTimer(), stopTimer()]);
      expect(b).toBeNull();
      expect(a?.log).toMatchObject({ date: '2026-11-27', start_time: '03:55', end_time: '04:10', minutes: 15 });
      await a?.revert();
    } finally {
      await settingSet('timer_active', '');
      vi.useRealTimers();
    }
  });

  it('补记按原话解析日期，日切前的钟点仍归前一本账', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(2026, 10, 28, 3, 30));
      const yesterday = await quickDraft('昨天 14:00-14:30 写周报', '2026-11-27');
      const early = await quickDraft('今天 02:00-02:30 写周报', '2026-11-27');
      const late = await quickDraft('今天 14:00-14:30 写周报', '2026-11-27');
      expect([yesterday.date, early.date, late.date]).toEqual(['2026-11-27', '2026-11-27', '2026-11-28']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('判断补记是否已发生时使用实际钟点，跨午夜的记录也显示真实结束时间', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(2026, 10, 28, 15, 30));
      const future = await quickDraft('明天 02:00-02:30 提前补记', '2026-11-28');
      expect(quickLogTiming(future, future.parse.start_min, future.parse.end_min)).toEqual({ date: '2026-11-28', future: true });
      vi.setSystemTime(new Date(2026, 10, 29, 0, 5));
      const recent = await quickDraft('刚才 30 分钟核对原稿', '2026-11-28');
      expect(quickLogTiming(recent, recent.parse.start_min, recent.parse.end_min)).toEqual({ date: '2026-11-28', future: false });
      const r = await commitQuickLog({ date: recent.date, text: recent.parse.text, start_min: recent.parse.start_min,
        end_min: recent.parse.end_min, minutes: recent.parse.minutes!, task_id: null });
      const block = (await dayView(recent.date, recent.date)).blocks.find(b => b.id === r.log.id);
      expect(block).toMatchObject({ start_time: '23:35', end_time: '00:05', minutes: 30, end: 1445 });
      await r.revert();
    } finally {
      vi.useRealTimers();
    }
  });

  it('清单补记要等时段结束，日切前的计划钟点属于次日凌晨', async () => {
    const date = '2027-06-20';
    const task = (await createTask({ title: '清点借用器材' })).row;
    const afternoon = (await planTask(task.id, date, { start_time: '15:00' })).slot!;
    const early = (await planTask(task.id, date, { start_time: '02:00' })).slot!;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(2027, 5, 20, 10, 0));
      expect(await recordListLog({ slot: afternoon, task }, 30)).toBeNull();
      expect(await recordListLog({ slot: early, task }, 30)).toBeNull();
      vi.setSystemTime(new Date(2027, 5, 20, 15, 29));
      expect(await recordListLog({ slot: afternoon, task }, 30)).toBeNull();
      vi.setSystemTime(new Date(2027, 5, 20, 15, 30));
      const actual = await recordListLog({ slot: afternoon, task }, 30);
      expect(actual?.log).toMatchObject({ date, start_time: '15:00', end_time: '15:30', minutes: 30 });
      await actual?.revert();
      vi.setSystemTime(new Date(2027, 5, 21, 2, 30));
      const overnight = await recordListLog({ slot: early, task }, 30);
      expect(overnight?.log).toMatchObject({ date, start_time: '02:00', end_time: '02:30', minutes: 30 });
      await overnight?.revert();
    } finally {
      vi.useRealTimers();
    }
  });

  it('手动实录只接受 1 至 1440 的整数分钟，无效值不写库', async () => {
    const input = { date: DEMO_TODAY, text: '归整单据', start_min: null, end_min: null, task_id: null };
    const before = await all('log_entry');
    for (const minutes of [0, -1, 1.5, 1441, 99999, Infinity, NaN]) {
      await expect(commitQuickLog({ ...input, minutes })).rejects.toThrow(RangeError);
    }
    expect(await all('log_entry')).toEqual(before);
    for (const minutes of [1, 1440]) {
      const entry = await commitQuickLog({ ...input, minutes });
      expect(entry.log.minutes).toBe(minutes);
      await entry.revert();
    }
  });

  it('删掉最后一条计划会收起事务，撤销后恢复计划和判定', async () => {
    const date = '2026-12-01';
    const task = (await createTask({ title: '校对快递地址' })).row;
    const slot = (await planTask(task.id, date)).slot!;
    await ruleOutcome({ plan_slot_id: slot.id, task_id: task.id, date, state: 'done' });
    const removed = await purgeSlot(slot.id);
    expect(await get('outcome', slot.id)).toBeUndefined();
    expect((await openLoops(date, 200)).some(r => r.task_id === task.id)).toBe(false);
    await removed!.revert();
    expect((await get('outcome', slot.id))?.state).toBe('done');
    expect(await get('plan_slot', slot.id)).toBeDefined();
    await settleDay(date, { confirm: true });
    expect(await purgeSlot(slot.id)).toBeNull();
    expect(await get('plan_slot', slot.id)).toBeDefined();
  });

  it('删除顺延后的计划不会让旧计划重新出现在欠账里', async () => {
    const date = '2026-12-05';
    const oldDate = addDays(date, -2);
    const task = (await createTask({ title: '打印寄件凭条' })).row;
    const old = (await planTask(task.id, oldDate)).slot!;
    await ruleOutcome({ plan_slot_id: old.id, task_id: task.id, date: oldDate, state: 'missed' });
    await settleDay(oldDate, { confirm: true });
    expect((await openLoops(date, 200)).some(r => r.slot_id === old.id)).toBe(true);
    const latest = (await shiftSlotToDate(old.id, date))!.copy;
    expect((await openLoops(date, 200)).some(r => r.slot_id === old.id)).toBe(false);
    const removed = await purgeSlot(latest.id);
    expect(removed).not.toBeNull();
    expect(await get('plan_slot', old.id)).toBeDefined();
    expect((await openLoops(date, 200)).some(r => r.task_id === task.id)).toBe(false);
  });

  it('顺延是「旧格子留痕 + 未来再排一次」，不是移动（拖延榜读的就是这条链）', async () => {
    const v = await dayView(DEMO_TODAY, DEMO_TODAY);
    const plan = kindOf(v, 'plan')[0];
    const task = await get('task', plan.task_id!);
    const before = task!.shift_count;
    const sh = await shiftSlotToDate(plan.id!, TOMORROW);
    const after = await get('task', plan.task_id!);
    expect([sh!.copy.date, sh!.copy.start_time, after!.shift_count]).toEqual([TOMORROW, plan.slot!.start_time, before + 1]);
    expect(await get('plan_slot', plan.id!)).toBeDefined();          // 原来的格子还在
    expect(await shiftSlotToDate(plan.id!, TOMORROW)).toBeNull();
    expect((await get('task', plan.task_id!))!.shift_count).toBe(before + 1);
    await sh!.revert();
    expect(await get('plan_slot', sh!.copy.id)).toBeUndefined();
    expect((await get('task', plan.task_id!))!.shift_count).toBe(before);
  });

  it('定时、只定开始时间和随时可做的排期，顺延后只在目标日显示，撤销恢复原日', async () => {
    const date = '2027-06-03';
    const next = addDays(date, 1);
    const modes = [
      { start_time: '10:00', end_time: '11:00', minutes: 60 },
      { start_time: '12:00' },
      {},
    ];
    for (const [index, timing] of modes.entries()) {
      const { slot } = await planNewTask({ title: '整理第 ' + (index + 1) + ' 批单据' }, date, timing);
      const shifted = await shiftSlotToDate(slot!.id, next);
      expect(shifted).not.toBeNull();
      const daySlotIds = async (day: string) => {
        const view = await dayView(day, date);
        return [...kindOf(view, 'plan').map(block => block.id), ...view.list_rows.map(row => row.slot.id)];
      };
      expect(await daySlotIds(date)).not.toContain(slot!.id);
      expect(await daySlotIds(next)).toContain(shifted!.copy.id);
      expect((await plannedTaskChoices(date)).some(choice => choice.id === slot!.task_id)).toBe(false);
      expect((await plannedTaskChoices(next)).some(choice => choice.id === slot!.task_id)).toBe(true);
      expect((await previewDay(date)).items.find(item => item.plan_slot_id === slot!.id))
        .toMatchObject({ bucket: 'shifted', shifted_to: next });
      await shifted!.revert();
      expect(await daySlotIds(date)).toContain(slot!.id);
      expect(await daySlotIds(next)).not.toContain(shifted!.copy.id);
    }
  });

  it('没做完可保留原日实录，没做保留原日结果，接着顺延也不会覆盖它们', async () => {
    const date = '2027-06-05';
    const next = addDays(date, 1);
    const partial = await planNewTask({ title: '核对物料清单' }, date, { minutes: 60 });
    const missed = await planNewTask({ title: '打印领用单' }, date);
    const logged = await commitQuickLog({ date, text: '核对物料清单', minutes: 20,
      task_id: partial.slot!.task_id, start_min: null, end_min: null });
    await ruleOutcome({ plan_slot_id: partial.slot!.id, task_id: partial.slot!.task_id, date, state: 'partial' });
    await ruleOutcome({ plan_slot_id: missed.slot!.id, task_id: missed.slot!.task_id, date, state: 'missed' });
    const nextPartial = await shiftSlotToDate(partial.slot!.id, next);
    expect(await shiftSlotToDate(missed.slot!.id, next)).not.toBeNull();
    const { report } = await settleDay(date, { confirm: true });
    const { items, metrics } = reportItems(report);
    expect(items.find(item => item.plan_slot_id === partial.slot!.id))
      .toMatchObject({ bucket: 'partial', shifted_to: next, actual_min: 20, log_ids: [logged.log.id] });
    expect(items.find(item => item.plan_slot_id === missed.slot!.id)).toMatchObject({ bucket: 'missed', shifted_to: next });
    expect(metrics).toMatchObject({ item_done_cnt: 0, item_planned_cnt: 2, missed_cnt: 1, actual_min: 20 });
    expect((await dayView(date, date)).list_rows).toEqual([]);
    expect((await dayView(next, date)).list_rows.find(row => row.slot.id === nextPartial!.copy.id)?.item?.bucket).toBe('unknown');
  });

  it('顺延后已做成的事务跨日不再催办，再次遗漏仍会出现', async () => {
    const day = '2027-06-01';
    const task = (await createTask({ title: '归还样本' })).row;
    const original = (await planTask(task.id, day)).slot!;
    await ruleOutcome({ plan_slot_id: original.id, task_id: task.id, date: day, state: 'missed' });
    const shifted = (await shiftSlotToDate(original.id, addDays(day, 1)))!.copy;
    await ruleOutcome({ plan_slot_id: shifted.id, task_id: task.id, date: shifted.date, state: 'done' });
    await settleDay(shifted.date, { confirm: true });
    const next = (await planTask(task.id, addDays(day, 2))).slot!;
    await ruleOutcome({ plan_slot_id: next.id, task_id: task.id, date: next.date, state: 'missed' });
    const debt = (await openLoops(addDays(day, 3), 1000)).filter(row => row.task_id === task.id);
    expect(debt.map(row => row.slot_id)).toEqual([next.id]);
    expect(await get('outcome', original.id)).toMatchObject({ state: 'missed' });
  });

  it('清单排进晚间时段，轴与对账都使用新时长，午夜结束精确到 00:00', async () => {
    const date = '2027-06-10';
    const task = (await createTask({ title: '整理晚班交接', estimate_min: 15 })).row;
    const slot = (await planTask(task.id, date)).slot!;
    const undo = await promoteSlot(slot.id, 1410, 30);
    expect(await get('plan_slot', slot.id)).toMatchObject({ start_time: '23:30', end_time: '00:00', minutes: 30 });
    expect((await dayView(date, date)).blocks.find(row => row.id === slot.id)?.planned_min).toBe(30);
    expect((await previewDay(date)).items.find(row => row.plan_slot_id === slot.id)?.planned_min).toBe(30);
    const undoStep = await stepSlot(slot.id, -15);
    expect(await get('plan_slot', slot.id)).toMatchObject({ start_time: '23:15', end_time: '23:45' });
    await undo();
    expect(await get('plan_slot', slot.id)).toMatchObject({ start_time: '23:15', end_time: '23:45' });
    await undoStep!();
    await undo();
    expect(await get('plan_slot', slot.id)).toMatchObject({ minutes: 15, planned_mode: 'list' });
  });

  it('步进只能在那一天之内走，越出 00:00/24:00 就拒', async () => {
    const v = await dayView(TOMORROW, DEMO_TODAY);
    const plan = kindOf(v, 'plan')[0];
    const undo = await stepSlot(plan.id!, 15);
    expect(undo).not.toBeNull();
    const moved = await get('plan_slot', plan.id!);
    expect(moved!.start_time).toBe(addMinutes(plan.slot!.start_time!, 15));
    await undo!();
    expect((await get('plan_slot', plan.id!))!.start_time).toBe(plan.slot!.start_time);
    expect(await stepSlot(plan.id!, 1439)).toBeNull();
  });

  it('清单轨 ⇄ 时间轴：升格给时段，降回只擦时段不删条目', async () => {
    const v = await dayView(TOMORROW, DEMO_TODAY);
    const plan = kindOf(v, 'plan')[0];
    const undoDown = await demoteSlot(plan.id!);
    const down = await get('plan_slot', plan.id!);
    expect([down!.planned_mode, down!.start_time, down!.end_time]).toEqual(['list', null, null]);
    // 清单轨的条目还在库里，只是不再占时间轴（design §3.5）
    expect(kindOf(await dayView(TOMORROW, DEMO_TODAY), 'plan').find(b => b.id === plan.id)).toBeUndefined();
    expect((await dayView(TOMORROW, DEMO_TODAY)).list_rows.some(r => r.slot.id === plan.id)).toBe(true);
    await undoDown();
    const undoUp = await promoteSlot(plan.id!, 600, 45);
    const up = await get('plan_slot', plan.id!);
    expect([up!.planned_mode, up!.start_time, up!.end_time]).toEqual(['timed', '10:00', '10:45']);
    await undoUp();
    expect((await get('plan_slot', plan.id!))!.start_time).toBe(plan.slot!.start_time);
  });

  it('底图的「这次停开」当天生效，撤销就回来（不动事务状态）', async () => {
    const v = await dayView(Y, DEMO_TODAY);
    const base = kindOf(v, 'baseline');
    const rid = base[0].id.split(':')[2];
    const n = base.length;
    const undo = await cancelInstance(Y, rid);
    expect(kindOf(await dayView(Y, DEMO_TODAY), 'baseline').length).toBe(n - 1);
    expect((await get('task', base[0].task_id ?? ''))?.state).not.toBe('dropped');
    await undo();
    expect(kindOf(await dayView(Y, DEMO_TODAY), 'baseline').length).toBe(n);
  });

  it('「这事不做了」落事务状态，不顺手改计划格子', async () => {
    const v = await dayView(TOMORROW, DEMO_TODAY);
    const plan = kindOf(v, 'plan')[0];
    const undo = await dropTask(plan.task_id!);
    expect((await get('task', plan.task_id!))!.state).toBe('dropped');
    expect(await get('plan_slot', plan.id!)).toBeDefined();
    await undo();
    expect((await get('task', plan.task_id!))!.state).not.toBe('dropped');
  });
});

describe('补记的解析预览', () => {
  it('时段写在前面就吃掉它，剩下的是事由', async () => {
    const q = await quickDraft('下午2-4点 帮室友修电脑', DEMO_TODAY);
    expect([q.preview, q.parse.text]).toEqual(['14:00–16:00', '帮室友修电脑']);
    expect(q.parse.mode).toBe('range');
  });

  it('读不出时间也要给一条出路，不许只说「无法识别」', async () => {
    const q = await quickDraft('回导师邮件', DEMO_TODAY);
    expect(q.parse.mode).toBe('none');
    expect(q.preview).toContain('手动填');
  });

  it('时长和描述分别进入补记预览', async () => {
    const q = await quickDraft('晚上7点 复习概率论期中 60分钟', DEMO_TODAY);
    expect(q.parse.mode).toBe('duration');
    expect(q.parse.minutes).toBe(60);
    expect(q.parse.text).toBe('复习概率论期中');
  });

  it('只在实际所属账本里有唯一同名计划时才直接匹配', async () => {
    const date = '2027-01-18';
    const title = '核对演示版画册页码';
    const otherDay = await planNewTask({ title, id: 'match-other' }, addDays(date, -1));
    expect(otherDay.ok).toBe(true);
    expect(exactPlannedTask(title, await plannedTaskChoices(date))).toBeNull();
    const local = await planNewTask({ title, id: 'match-local' }, date);
    expect(exactPlannedTask(title + '！', await plannedTaskChoices(date))?.id).toBe('match-local');
    const duplicate = await planNewTask({ title, id: 'match-duplicate' }, date);
    expect(exactPlannedTask(title, await plannedTaskChoices(date))).toBeNull();
    await duplicate.revert?.();
    await local.revert?.();
    await otherDay.revert?.();
  });
});

describe('未入账时改描述（用户 11-26）', () => {
  it('没绑事务的格子能起名：新建事务绑上去，撤销后回到没绑', async () => {
    const slot = {
      id: 'p_name1', date: DEMO_TODAY, task_id: null, routine_id: null, start_time: '13:00', end_time: '13:30',
      planned_mode: 'timed' as const, due_hint: null, minutes: 30, source: 'manual' as const, confirmed: 0 as const,
      created_at: '', updated_at: '',
    };
    await put('plan_slot', asSlot(slot));
    const r = await nameSlot('p_name1', '帮室友修电脑');
    expect(r?.task.title).toBe('帮室友修电脑');
    expect((await get('plan_slot', 'p_name1'))?.task_id).toBe(r!.task.id);
    await r!.revert();
    expect((await get('plan_slot', 'p_name1'))?.task_id).toBeNull();
    expect(await get('task', r!.task.id)).toBeUndefined();
  });

  it('只记了时长、没写时段的实录改文字，流水账那行跟着变', async () => {
    const l = await commitQuickLog({ date: DEMO_TODAY, text: '取快递', start_min: null, end_min: null, minutes: 10, task_id: null });
    await editLog(l.log.id, { note: '下楼取快递' });
    const v = await dayView(DEMO_TODAY, DEMO_TODAY);
    expect(v.timeless.map(b => b.title)).toContain('下楼取快递');
    await l.revert();
  });
});

function addMinutes(hm: string, delta: number): string {
  const [h, m] = hm.split(':').map(Number);
  const t = h * 60 + m + delta;
  return String(Math.floor(t / 60)).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0');
}
