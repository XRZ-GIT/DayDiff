import { beforeEach, expect, it } from 'vitest';
import { addDays } from '../core/date';
import { closingLine, growthStage } from '../core/moments';
import { installKb } from '../kb/loader';
import { kbJson } from './testutil';
import { clearAll } from './db';
import { dayView, shiftSlotToDate } from './day';
import { clearRuling, previewDay, ruleOutcome, settleDay } from './diff';
import { finishDeadlineTask, planNewTask, planTask, saveDeadlineTask } from './task';
import { windowItems } from './report';
import { discover, weekScenes } from './reportMoments';
import { loadReportFocus } from './reportFocus';

const start = '2026-12-14';
const dates = [start, addDays(start, 1), addDays(start, 2)];
const coverage = { settled: 3, minimum: 3, trust: 1, changed: false };
const done = { bucket: 'done', task_id: 'one', outcome: 'done' } as const;
beforeEach(async () => { await clearAll(); await installKb(true, kbJson()); });

it('当天生长只看明确完成，按 1、3、5 件进阶，截止事项和关联排期去重', () => {
  const goal = { id: 'one', deadline_completed_on: dates[1], deadline_completed_ledger: start };
  expect(growthStage(start, [{ ...done, outcome: 'done_inferred' }, { ...done, bucket: 'partial' }], [])).toBe(0);
  expect(growthStage(start, [], [goal])).toBe(1);
  expect(growthStage(dates[1], [], [goal])).toBe(0);
  expect(growthStage(start, [done, done], [goal])).toBe(1);
  expect(growthStage(start, [done, done, done], [])).toBe(2);
  expect(growthStage(start, [done, done, done, done, done], [])).toBe(3);
});

it('撤销、日切及凌晨完成的截止目标会重新计算标志', async () => {
  const slot = (await planNewTask({ title: '交回图书' }, start)).slot!;
  await ruleOutcome({ plan_slot_id: slot.id, date: start, task_id: slot.task_id, state: 'done' });
  expect((await dayView(start, start)).growth).toBe(1);
  await clearRuling(slot.id);
  expect((await dayView(start, start)).growth).toBe(0);
  const goal = await saveDeadlineTask({ title: '长期任务' }, dates[2]);
  const change = await finishDeadlineTask(goal!.row.id, dates[1], start);
  expect((await dayView(start, undefined, new Date(dates[1] + 'T03:59:00'))).growth).toBe(1);
  expect((await dayView(dates[1], undefined, new Date(dates[1] + 'T04:00:00'))).growth).toBe(0);
  await change!.revert();
  expect((await dayView(start, start)).growth).toBe(0);
});

it('结账摘要分别计算做成、推进和主动顺延，没做和这次不算不计入', async () => {
  for (const state of ['done', 'partial', 'missed', 'excluded', 'shifted'] as const) {
    const slot = (await planNewTask({ title: state }, start)).slot!;
    if (state === 'shifted') await shiftSlotToDate(slot.id, dates[1]);
    else await ruleOutcome({ plan_slot_id: slot.id, task_id: slot.task_id, state, date: start });
  }
  expect(closingLine((await previewDay(start)).items)).toBe('做成 1 件 · 推进 1 件 · 顺延 1 件');
});

it('只串联真实的顺延排期，独立排期和续排不算主动顺延', async () => {
  const slot = (await planNewTask({ title: '提交材料' }, start)).slot!;
  const second = (await shiftSlotToDate(slot.id, dates[1]))!.copy;
  const third = (await shiftSlotToDate(second.id, dates[2]))!.copy;
  await ruleOutcome({ plan_slot_id: third.id, task_id: third.task_id, date: dates[2], state: 'done' });
  for (const date of dates) await settleDay(date, { confirm: true });
  const rows = await windowItems(start, dates[2]);
  const { plans } = await loadReportFocus(start, dates[2], dates[2], rows);
  const result = discover(rows, [], plans, coverage);
  expect(result?.text).toContain('顺延了 2 次');
  expect(result?.rows).toHaveLength(3);
  expect(discover(rows, [], new Map(), coverage)).toBeNull();
  expect(discover(rows.map(r => r.plan_slot_id === second.id ? { ...r, bucket: 'partial' } : r), [], plans, coverage)).toBeNull();
});

it('同一目标跨天累计只看有实录的时长，样本、可信度、过期状态都有门槛', async () => {
  const first = (await planNewTask({ title: '读书' }, start)).slot!;
  for (const date of dates) {
    const slot = date === start ? first : (await planTask(first.task_id!, date)).slot!;
    await ruleOutcome({ plan_slot_id: slot.id, task_id: slot.task_id, date, state: 'done' });
    await settleDay(date, { confirm: true });
  }
  const rows = await windowItems(start, dates[2]);
  const goals = [{ title: '阅读', rows: rows.map((r, i) => ({ ...r, title: '读第' + i + '章', actual_min: 15, log_ids: [String(i)] })) }];
  const find = (patch = {}) => discover(rows, goals, new Map(), { ...coverage, ...patch });
  expect(find()?.text).toContain('45 分钟');
  expect(find({ changed: true })).toBeNull();
  expect(find({ settled: 2 })).toBeNull();
  expect(find({ trust: 0.59 })).toBeNull();
  expect(discover(rows, [{ title: '阅读', rows }], new Map(), coverage)?.text).toContain('3 天');
  expect(weekScenes(goals, [], dates)).toHaveLength(1);
  expect(weekScenes(goals, [], dates)[0]).toContain('做成 3 件事');
  expect(weekScenes(goals, [], dates.slice(0, 1))[0]).toContain('15 分钟');
  expect(weekScenes(goals, [{ id: first.task_id!, date: start, label: '提前完成', title: '读书' }], dates)).toEqual(['在周一提前完成了「读书」']);
  expect(weekScenes(goals, [], [])).toEqual([]);
});

it('故事只取已结账的明确进展，没记录时长不会套用计划时间', async () => {
  for (const state of ['partial', 'missed', 'excluded', 'unknown'] as const) {
    const slot = (await planNewTask({ title: state }, start, { minutes: 60 })).slot!;
    if (state !== 'unknown') await ruleOutcome({ plan_slot_id: slot.id, task_id: slot.task_id, date: start, state });
  }
  await settleDay(start, { confirm: true });
  const rows = await windowItems(start, start);
  const scenes = weekScenes(rows.map(r => ({ title: r.title, rows: [r] })), [], dates);
  expect(scenes).toHaveLength(1);
  expect(scenes[0]).toContain('做了一部分');
  expect(scenes[0]).not.toMatch(/小时|分钟/);
});
