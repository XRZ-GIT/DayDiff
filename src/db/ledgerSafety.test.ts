import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { addDays } from '../core/date';
import { installKb } from '../kb/loader';
import { kbJson } from './testutil';
import { all, clearAll, get } from './db';
import { pinSlot, shiftSlotToDate, startTimer, stopTimer, timerState } from './day';
import { confirmDay, openLoops, previewDay, ruleOutcome } from './diff';
import { planNewTask, planTask, renameTask, setPlanPriority, setPlanReminder } from './task';
import { retime } from './timeline';
import { changeTask, taskIndex } from './management';
import { buildCsv } from './portable';

const day = '2027-04-05', tomorrow = addDays(day, 1);
beforeEach(async () => {
  await clearAll();
  await installKb(true, kbJson());
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(day + 'T10:00'));
});
afterEach(() => { vi.useRealTimers(); });

it('撤销钉时间保留后来修改的优先级和提醒，旧撤销不覆盖较新的排期', async () => {
  const slot = (await planNewTask({ title: '准备报告' }, day)).slot!;
  const undo = await pinSlot(slot.id, 540);
  await setPlanPriority(slot.id, 'must');
  await setPlanReminder(slot.id, '08:45');
  const revision = (await get('plan_slot', slot.id))!.reminder_revision;
  await undo();
  expect(await get('plan_slot', slot.id)).toMatchObject({
    start_time: null, priority: 'must', remind_at: '08:45', reminder_revision: revision,
  });
  const older = await pinSlot(slot.id, 600);
  await pinSlot(slot.id, 660);
  await older();
  expect((await get('plan_slot', slot.id))?.start_time).toBe('11:00');
});

it('撤销改名保留备注与顺延，CSV 按关联事务导出实际次数', async () => {
  const slot = (await planNewTask({ title: '整理报告' }, day)).slot!;
  const changed = (await renameTask(slot.task_id!, '整理最新报告'))!;
  await changeTask(changed.row, { action: 'edit', options: { notes: '保留这条备注' } }, day);
  await shiftSlotToDate(slot.id, tomorrow);
  await changed.revert();
  expect(await get('task', slot.task_id!)).toMatchObject({ title: '整理报告', notes: '保留这条备注', shift_count: 1 });
  expect((await buildCsv(day, tomorrow)).match(/"整理报告","list","manual","1"/g)).toHaveLength(2);
});

it.each(['撤销顺延','重算昨天'])('%s 不删除今天正在计时的续排', async action => {
  const slot = (await planNewTask({ title: '提交报告' }, day)).slot!;
  const mark = (state: 'missed' | 'done') => ruleOutcome({ plan_slot_id: slot.id, date: day, task_id: slot.task_id, state });
  await mark('missed');
  const previous = await confirmDay(day, day);
  const next = (await all('plan_slot')).find(s => s.date === tomorrow)!;
  vi.setSystemTime(new Date(tomorrow + 'T09:00'));
  await startTimer(next.id);
  if (action === '撤销顺延') await previous.rollover!.revert();
  else { await mark('done'); await confirmDay(day, tomorrow); }
  expect((await timerState())?.slot_id).toBe(next.id);
  expect(await get('plan_slot', next.id)).toBeDefined();
  vi.setSystemTime(new Date(tomorrow + 'T09:25'));
  const stopped = await stopTimer();
  expect((await previewDay(tomorrow)).items.find(i => i.plan_slot_id === next.id)?.log_ids).toContain(stopped!.log.id);
});

it.each([false, true])('次日完成只解除普通事务催办，保留原日历史和数量目标（有目标=%s）', async goal => {
  const first = (await planNewTask({ title: '寄包裹' }, day)).slot!;
  if (goal) await changeTask((await get('task', first.task_id!))!,
    { action: 'edit', options: { target: { total: 5, unit: '件' } } }, day);
  const next = (await planTask(first.task_id!, tomorrow)).slot!;
  await ruleOutcome({ date: day, task_id: first.task_id, plan_slot_id: first.id, state: 'missed' });
  await confirmDay(day, day);
  await ruleOutcome({ date: tomorrow, task_id: next.task_id, plan_slot_id: next.id, state: 'done' });
  await confirmDay(tomorrow, tomorrow);
  const third = addDays(day, 2);
  expect((await taskIndex(third, third))[0].archived).toBe(!goal);
  expect(await openLoops(third)).toHaveLength(goal ? 1 : 0);
  expect((await previewDay(day)).items[0].bucket).toBe('missed');
});

it('已有排期原地补上跨日切时段和截止日，撤销一起还原', async () => {
  const first = (await planNewTask({ title: '凌晨交接' }, day)).slot!;
  const changed = await retime(first, { start: 1440 + 3 * 60 + 50, minutes: 30, priority: 'normal', due_date: tomorrow });
  expect(changed!.slot).toMatchObject({ start_time: '03:50', end_time: '04:20' });
  expect((await get('task', first.task_id!))?.due_date).toBe(tomorrow);
  await changed!.revert();
  expect((await get('task', first.task_id!))?.due_date).toBeNull();
  expect((await get('plan_slot', first.id))?.start_time).toBeNull();
});
