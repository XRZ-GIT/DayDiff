import { beforeEach, expect, it } from 'vitest';
import { addDays } from '../core/date';
import { installKb } from '../kb/loader';
import { kbJson } from './testutil';
import { all, clearAll, del, get } from './db';
import { dayView } from './day';
import { confirmDay, openLoops, previewDay, ruleOutcome } from './diff';
import { saveDeadlineTask, finishDeadlineTask, planNewTask, planTask } from './task';
import { parseRoutineNL, saveRoutine } from './routine';
import { recoveryQueue, resolveOldTask } from './recovery';
import { enterBook } from './returnState';
import { loadReportActivity } from './reportActivity';
import { loadReportFocus } from './reportFocus';

const date = '2029-04-01', book = addDays(date, 14);
beforeEach(async () => {
  await clearAll();
  await installKb(true, kbJson());
  await enterBook(date);
});

it('当日完成收起关联计划，保留对账凭据，撤销时恢复清单和未来时段', async () => {
  const { row } = (await saveDeadlineTask({ title: '提交材料' }, date))!;
  await planTask(row.id, date);
  await planTask(row.id, book, { start_time: '10:00', end_time: '11:00' });
  const change = (await finishDeadlineTask(row.id, date))!;
  expect((await dayView(date, date)).list_rows).toHaveLength(0);
  expect((await previewDay(date)).items[0].bucket).toBe('done');
  expect((await dayView(book, date)).blocks.some(b => b.slot?.task_id === row.id)).toBe(false);
  expect((await loadReportActivity([], date, book, [])).achievements[0].label).toBe('按时完成');
  await change.revert();
  expect((await dayView(date, date)).list_rows).toHaveLength(1);
  expect((await dayView(book, date)).blocks.some(b => b.slot?.task_id === row.id)).toBe(true);
});

it('两周空白不生成日账、例行欠账或重要事项警示，按任务去重并保留部分进度', async () => {
  const slot = (await planNewTask({ title: '整理笔记' }, date, { priority: 'must' })).slot!;
  await ruleOutcome({ plan_slot_id: slot.id, task_id: slot.task_id, date, state: 'partial' });
  await planTask(slot.task_id!, addDays(date, 2));
  await planNewTask({ title: '取包裹' }, date);
  await saveRoutine(parseRoutineNL('每天 10:00 健身 60 分钟', date).draft!);
  await enterBook(book);
  const q = await recoveryQueue(book);
  expect(q.items).toHaveLength(2);
  expect(q.items[0]).toMatchObject({ partial: true, archived: true, source: { priority: 'must' } });
  expect(await openLoops(book)).toEqual([]);
  expect((await loadReportFocus(date, book, book, [])).risks).toEqual([]);
  expect((await previewDay(addDays(date, 4))).items).toEqual([]);
  expect((await previewDay(addDays(date, 2))).items.every(row => row.bucket === 'unknown')).toBe(true);
  expect((await previewDay(book)).items.length).toBeGreaterThan(0);
  expect(await all('diff_report')).toEqual([]);
  const activity = await loadReportActivity([], date, book, []);
  expect(activity.coverage).toMatchObject({ recorded: 1, archived: 2, blank: 13 });
  expect(activity.recurring[0].expected).toBe(1);
  await enterBook(book, true);
  expect((await enterBook(book)).dismissed).toBe(true);
  expect((await recoveryQueue(book)).items).toHaveLength(2);
});

it('继续安排只生成一个新计划，保留优先级，不增加顺延次数；可撤销', async () => {
  const slot = (await planNewTask({ title: '整理项目资料' }, date, { priority: 'important' })).slot!;
  await enterBook(book);
  const [item] = (await recoveryQueue(book)).items;
  const change = await resolveOldTask(item, book, 'plan');
  expect((await dayView(book, book)).list_rows[0].slot.priority).toBe('important');
  expect((await get('task', slot.task_id!))?.shift_count).toBe(0);
  expect(await resolveOldTask(item, book, 'plan')).toBeNull();
  await change!.revert();
  expect((await recoveryQueue(book)).items).toHaveLength(1);
  await confirmDay(book, book);
  expect((await resolveOldTask(item, book, 'plan'))?.date).toBe(addDays(book, 1));
});

it('补记可保留日期未知，也可指定日期，原日不伪造完成', async () => {
  await planNewTask({ title: '交申请表' }, date);
  await enterBook(book);
  const [item] = (await recoveryQueue(book)).items;
  const result = await resolveOldTask(item, book, 'done');
  expect((await get('task', item.task.id))?.recovered_done_on).toBeNull();
  expect((await recoveryQueue(book)).items).toHaveLength(0);
  expect((await loadReportActivity([], date, book, [])).achievements).toHaveLength(0);
  await result!.revert();
  await resolveOldTask(item, book, 'done', addDays(date, 5));
  expect((await loadReportActivity([], date, book, [])).achievements[0].date).toBe(addDays(date, 5));
  expect((await previewDay(date)).items[0].bucket).toBe('unknown');
});

it('短期保留补账入口，满四天归档，已确认和已有未来排期的任务不再提示', async () => {
  const slot = (await planNewTask({ title: '买菜' }, date)).slot!;
  await planTask(slot.task_id!, book);
  const done = (await planNewTask({ title: '寄信' }, date)).slot!;
  await ruleOutcome({ plan_slot_id: done.id, task_id: done.task_id, date, state: 'done' });
  await planNewTask({ title: '洗车' }, date);
  await enterBook(addDays(date, 1));
  expect((await recoveryQueue(addDays(date, 1))).pendingDates).toEqual([date]);
  expect((await enterBook(addDays(date, 4))).through).toBe('');
  expect((await enterBook(addDays(date, 8))).through).toBe(addDays(date, 7));
  const q = await recoveryQueue(addDays(date, 8));
  expect(q.items.map(row => row.task.title)).toEqual(['洗车']);
  await resolveOldTask(q.items[0], addDays(date, 8), 'drop');
  expect((await recoveryQueue(addDays(date, 8))).items).toHaveLength(0);
});

it('升级时从旧记录恢复，超过 30 天不逐日补账，日期回退不能归档今天', async () => {
  const future = addDays(book, 50);
  await planNewTask({ title: '完成学期论文' }, date);
  await del('setting', 'ledger_return');
  const state = await enterBook(future);
  expect(state.through).toBe(addDays(future, -1));
  expect((await recoveryQueue(future)).items[0].archived).toBe(true);
  expect((await enterBook(book)).through).toBe(addDays(book, -1));
});

it('只记过截止事项的日期无需补账，未来已取消的计划不占记录天数', async () => {
  const { row } = (await saveDeadlineTask({ title: '上传报名表' }, book))!;
  await planTask(row.id, book);
  await finishDeadlineTask(row.id, date);
  await enterBook(book);
  const report = await loadReportActivity([], date, book, []);
  expect(report.coverage.states.get(date)).toBe('已记录 · 无需结账');
  expect(report.coverage.states.get(book)).toBe('未记录');
  expect(report.achievements[0].label).toBe('提前完成');
});

it('归档后手动查看或结账不自动派生遗漏与顺延', async () => {
  await planNewTask({ title: '核对档案' }, date);
  await enterBook(book);
  const { result, rollover } = await confirmDay(date, book);
  expect(result.metrics).toMatchObject({ missed_cnt: 0, item_planned_cnt: 0 });
  expect(rollover).toBeUndefined();
  expect((await previewDay(date)).items[0].bucket).toBe('unknown');
});
