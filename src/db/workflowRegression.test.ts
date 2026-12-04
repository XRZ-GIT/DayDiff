import { beforeAll, expect, it, vi } from 'vitest';
import { addDays, parseHM, spanOf } from '../core/date';
import { expandRoutine } from '../core/routine';
import { installKb } from '../kb/loader';
import { all, get, settingSet } from './db';
import { commitQuickLog, dayView, overduePlanChecks, stopTimer } from './day';
import { confirmDay, pendingRulings, previewDay, recomputeDay, ruleOutcome } from './diff';
import { getModelSettings, saveLlm, suggestTaskCategory } from './llm';
import { deferPlanCheck, openReminders } from './notify';
import { buildFeedIcs, buildSnapshot, parseSnapshot, restoreSnapshot, snapshotJson } from './portable';
import { collectPeriod } from './report';
import { archiveRoutine, moveInstance, parseRoutineNL, saveRoutine } from './routine';
import { finishDeadlineTask, planNewTask, planTask, saveDeadlineTask, setPlanPriority } from './task';
import { kbJson } from './testutil';
import type { OutcomeState, PlanSlotRow } from '../types';

beforeAll(async () => installKb(true, kbJson()));

async function plan(date: string, title: string, start_time: string | null = null, end_time: string | null = null) {
  return (await planNewTask({ title }, date, { start_time, end_time })).slot!;
}
const mark = (slot: PlanSlotRow, state: OutcomeState) => ruleOutcome({ plan_slot_id: slot.id, date: slot.date, task_id: slot.task_id, state });

it('结账等待未结束的时段，也等待用户明确留到结账的自主日常', async () => {
  const date = '2029-03-21';
  const late = await plan(date, '发晚间会议纪要', '20:00', '21:00');
  const routine = parseRoutineNL('每天 10:00 健身 60 分钟', date).draft!;
  await saveRoutine({ ...routine, end_date: date });
  const slot = 'base:' + date + ':' + routine.id;
  await deferPlanCheck(date, slot);
  await expect(confirmDay(date, date, new Date('2029-03-21T18:10'))).rejects.toThrow(/还.*未结束/);
  await expect(confirmDay(date, date, new Date('2029-03-21T21:10'))).rejects.toThrow(/留到结账/);
  expect(await get('diff_report', date)).toBeUndefined();
  expect(pendingRulings(await previewDay(date), { includeInferredMisses: true }).some(item => item.plan_slot_id === slot)).toBe(true);
  await ruleOutcome({ plan_slot_id: slot, date, state: 'done' });
  await mark(late, 'done');
  expect((await confirmDay(date, date, new Date('2029-03-21T21:10'))).result.items.map(item => item.bucket)).toEqual(['done', 'done']);
});

it('改判会同步次日自动续排，保留用户改过的次日安排', async () => {
  const date = '2029-04-01', next = addDays(date, 1);
  const resolved = await plan(date, '整理旧审批记录');
  const unfinished = await plan(date, '核对缺页材料');
  const edited = await plan(date, '汇总原始调查数据');
  await mark(resolved, 'partial');
  await mark(unfinished, 'done');
  await mark(edited, 'partial');
  expect((await confirmDay(date, date)).rollover?.count).toBe(2);
  const original = (await dayView(next, next)).list_rows.find(row => row.slot.shifted_from_id === edited.id)!.slot;
  await setPlanPriority(original.id, 'must');
  await mark(resolved, 'done');
  await mark(unfinished, 'missed');
  await mark(edited, 'done');
  const updated = await confirmDay(date, next);
  expect(updated.rollover?.count).toBe(1);
  expect(updated.result.items.find(item => item.plan_slot_id === resolved.id)?.shifted_to).toBeUndefined();
  const nextSlots = (await dayView(next, next)).list_rows.map(row => row.slot);
  expect(nextSlots.map(slot => slot.task_id).sort()).toEqual([edited.task_id, unfinished.task_id].sort());
  expect(nextSlots.find(slot => slot.id === original.id)?.priority).toBe('must');
  expect((await confirmDay(date, next)).rollover).toBeUndefined();
});

it('跨日切点仍能核对上一账本的事项，已经结束不再发开始提醒', async () => {
  const date = '2029-04-03';
  const night = await plan(date, '核对凌晨交接记录', '03:30', '04:30');
  const before = new Date('2029-04-04T03:55');
  expect(overduePlanChecks(await dayView(date, undefined, before), before)).toEqual([]);
  const after = new Date('2029-04-04T04:30');
  expect(overduePlanChecks(await dayView(date, undefined, after), after).map(row => row.slot.id)).toContain(night.id);
  await mark(night, 'partial');
  expect(overduePlanChecks(await dayView(date, undefined, after), after)).toEqual([]);
  const ordinary = await plan(date, '核对午间收据', '11:00', '12:00');
  expect((await openReminders(date, '11:20')).some(item => item.plan_slot_id === ordinary.id && item.kind === 'plan_start')).toBe(true);
  expect((await openReminders(date, '12:00')).some(item => item.plan_slot_id === ordinary.id && item.kind === 'plan_start')).toBe(false);
});

it('拒绝损坏的日常备份，保留本机账本', async () => {
  const original = await buildSnapshot();
  const damaged = { ...original, rows: { routine: [{ id: 'missing-structure' }] } };
  expect(() => parseSnapshot(snapshotJson(damaged))).toThrow(/routine/);
  await expect(restoreSnapshot(damaged, undefined, true)).rejects.toThrow(/routine/);
  expect((await buildSnapshot()).rows).toEqual(original.rows);
});

it('日常改期撞上同一条日常时保留原日，归档后补记重算不抹掉历史', async () => {
  const date = '2025-03-09';
  const routine = parseRoutineNL('每天 09:00 健身 30 分钟', date).draft!;
  await saveRoutine({ ...routine, end_date: addDays(date, 2) });
  const tomorrow = addDays(date, 1);
  await expect(moveInstance(routine.id, date, tomorrow)).rejects.toThrow(/已有同一日程/);
  expect(expandRoutine((await get('routine', routine.id))!, date, { anchor_date: date, week_starts_on_monday: 1 })).toBeTruthy();
  const slot = 'base:' + date + ':' + routine.id;
  await ruleOutcome({ date, plan_slot_id: slot, state: 'done' });
  await confirmDay(date, date);
  await archiveRoutine(routine.id);
  await commitQuickLog({ date, text: '午后读书', start_min: 720, end_min: 750, minutes: 30, task_id: null });
  expect((await recomputeDay(date)).result.items.find(item => item.plan_slot_id === slot)?.bucket).toBe('done');
});

it('截止事项完成或撤销会同步同日排期、未来排期和提醒', async () => {
  const date = '2029-04-09', next = addDays(date, 1);
  const { row } = (await saveDeadlineTask({ title: '提交项目盖章材料' }, next))!;
  const current = (await planTask(row.id, date, { start_time: '13:00', end_time: '14:00' })).slot!;
  const duplicateDay = (await planTask(row.id, date, { start_time: '18:00', end_time: '19:00' })).slot!;
  const future = (await planTask(row.id, next)).slot!;
  const result = (await finishDeadlineTask(row.id, next, date))!;
  const today = await previewDay(date);
  expect(today.items.find(item => item.plan_slot_id === current.id)?.bucket).toBe('done');
  expect(today.items.find(item => item.plan_slot_id === duplicateDay.id)?.bucket).toBe('excluded');
  expect((await get('task', row.id))?.deadline_completed_on).toBe(next);
  expect((await previewDay(next)).items.find(item => item.plan_slot_id === future.id)?.bucket).toBe('excluded');
  expect((await openReminders(date, '13:30')).some(item => item.plan_slot_id === current.id)).toBe(false);
  await result.revert();
  expect((await previewDay(date)).items.find(item => item.plan_slot_id === current.id)?.bucket).toBe('unknown');
  expect((await openReminders(date, '13:30')).some(item => item.plan_slot_id === current.id && item.kind === 'plan_start')).toBe(true);
});

it('导出日历按墙上日期写凌晨计划和跨午夜结束时间', async () => {
  const date = '2029-04-12';
  const overnight = await plan(date, '整理夜间记录', '23:40', '00:20');
  const early = await plan(date, '确认备份产物', '01:00', '01:30');
  const events = (await buildFeedIcs(3, new Date('2029-04-12T10:00'))).split('BEGIN:VEVENT');
  expect(events.find(event => event.includes(overnight.id))).toMatch(/DTSTART:20290412T234000\r\nDTEND:20290413T002000/);
  expect(events.find(event => event.includes(early.id))).toContain('DTSTART:20290413T010000');
});

it('25 小时计时分段后总量不丢失，撤销恢复原账', async () => {
  const before = await all('log_entry');
  const started = new Date('2029-04-21T09:00');
  const stopped = new Date('2029-04-22T10:00');
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(stopped);
    await settingSet('timer_active', JSON.stringify({ slot_id: 'timer-slot', task_id: null, title: '跨日计时',
      started_min: 9 * 60, started_at: started.toISOString(), date: '2029-04-21' }));
    const result = (await stopTimer())!;
    expect(result.minutes).toBe(1500);
    const rows = (await all('log_entry')).filter(row => row.note === '跨日计时');
    expect(rows.map(row => [row.date, row.minutes]).sort()).toEqual([['2029-04-21', 1140], ['2029-04-22', 360]]);
    for (const row of rows) expect(spanOf({ start_time: row.start_time!, end_time: row.end_time! }).minutes).toBe(row.minutes);
    expect(parseHM(rows.find(row => row.date === '2029-04-22')!.start_time!)).toBe(240);
    await result.revert();
    expect(await all('log_entry')).toEqual(before);
  } finally { vi.useRealTimers(); }
});

it('左侧趋势与周报统一按设置中的周起始日', async () => {
  await settingSet('week_starts_on_monday', '0');
  try {
    const report = await collectPeriod('week', '2029-03-25', { analyze: false });
    expect([report.start, report.end, report.trend.at(-1)?.start]).toEqual(['2029-03-25', '2029-03-31', '2029-03-25']);
  } finally { await settingSet('week_starts_on_monday', '1'); }
});

it('并发模型请求共享预算，并释放未用完的预留额度', async () => {
  await saveLlm({ providerId: 'custom', url: 'https://model.invalid/check', model: '', key: '', budget: '0.001' });
  const tick = vi.spyOn(Date, 'now');
  const start = Date.now();
  tick.mockReturnValue(start);
  let release: (() => void) | undefined;
  const request = vi.fn(() => new Promise<Response>(resolve => { release = () => resolve(new Response('study')); }));
  vi.stubGlobal('fetch', request);
  try {
    const replies = ['核对作业', '阅读笔记', '整理课堂练习'].map(title => suggestTaskCategory(title));
    await vi.waitFor(() => expect(release).toBeDefined());
    tick.mockReturnValue(start + 1000);
    release!();
    expect((await Promise.all(replies)).filter(Boolean)).toHaveLength(1);
    expect(request).toHaveBeenCalledTimes(1);
    expect((await getModelSettings()).spent).toBe(0.0006);
    request.mockResolvedValue(new Response('study'));
    expect(await suggestTaskCategory('补看课程记录')).toBe('study');
    expect((await getModelSettings()).spent).toBeLessThanOrEqual(0.001);
  } finally {
    vi.unstubAllGlobals();
    tick.mockRestore();
  }
});
