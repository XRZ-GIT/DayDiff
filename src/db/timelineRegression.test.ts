import { beforeEach, expect, it } from 'vitest';
import { addDays, todayISO } from '../core/date';
import { planTarget } from '../core/quicklog';
import { restorePosition } from '../core/todayQueue';
import { installKb } from '../kb/loader';
import { kbJson } from './testutil';
import { all, clearAll, get } from './db';
import { commitQuickLog, dayView, discardTimer, editLog, nextAppointment, pinSlot, purgeSlot,
  shiftSlotToDate, startTimer, stepSlot, timerState } from './day';
import { existingSlot, retime, scheduleConflict, timedBlocks } from './timeline';
import { finishDeadlineTask, planNewTask, planTask, saveDeadlineTask } from './task';

const date = addDays(todayISO(), 1);
beforeEach(async () => {
  await clearAll();
  await installKb(true, kbJson());
});

it('同一开始点补时长只更新原计划，另一场安排仍然可单独排', async () => {
  const slot = (await planNewTask({ title:'散步' }, date, { start_time:'19:00', priority:'important' })).slot!;
  const rows = (await dayView(date, date)).list_rows;
  expect(existingSlot(rows,slot.task_id!,1200)).toBeUndefined();
  const source = existingSlot(rows,slot.task_id!,1140)!;
  const saved = await retime(source, { start:1140, minutes:30, priority:'important' });
  expect(saved?.slot).toMatchObject({id:slot.id,end_time:'19:30'});
  expect(await all('plan_slot')).toHaveLength(1);
  await saved!.revert();
  expect((await get('plan_slot',slot.id))?.end_time).toBeNull();
});

it('计时期间不能删除、顺延、改时间或撤销创建，取消计时可撤回', async () => {
  const result = await planNewTask({ title:'计时保护' }, date, { start_time:'16:00' });
  const id = result.slot!.id;
  const timer = (await startTimer(id))!;
  expect(await purgeSlot(id)).toBeNull();
  expect(await shiftSlotToDate(id,addDays(date,1))).toBeNull();
  expect(await stepSlot(id,15)).toBeNull();
  await expect(pinSlot(id,600)).rejects.toThrow();
  await result.revert!();
  expect((await get('plan_slot',id))?.start_time).toBe('16:00');
  const restore = await discardTimer(timer);
  expect(await timerState()).toBeNull();
  expect(await all('log_entry')).toHaveLength(0);
  await restore!();
  expect((await timerState())?.slot_id).toBe(id);
});

it('过时的实录撤销不会覆盖后续修改，也不会复活已撤销的记录', async () => {
  const created = await commitQuickLog({date,text:'跑步',task_id:null,minutes:60,start_min:600,end_min:660});
  const first = await editLog(created.log.id,{end_time:'11:20',minutes:80});
  const second = await editLog(created.log.id,{note:'新备注'});
  await first!();
  expect((await get('log_entry',created.log.id))?.note).toBe('新备注');
  await created.revert();
  await second!();
  expect(await all('log_entry')).toHaveLength(0);
});

it('步进可跨午夜但不能跨日切，失败不改变原时间', async () => {
  const slot = (await planNewTask({title:'早班'},date,{start_time:'04:00',end_time:'05:00'})).slot!;
  expect(await stepSlot(slot.id,-15)).toBeNull();
  expect((await get('plan_slot',slot.id))?.start_time).toBe('04:00');
  const night = (await planNewTask({title:'夜班'},date,{start_time:'23:50',end_time:'00:30'})).slot!;
  expect(await stepSlot(night.id,15)).toBeTruthy();
  expect(await get('plan_slot',night.id)).toMatchObject({start_time:'00:05',end_time:'00:45'});
});

it('开始点参与最近安排和冲突检查，不虚构占用分钟，不误判相邻区间',async () => {
  const slot = (await planNewTask({title:'打电话'},date,{start_time:'15:40'})).slot!;
  await planNewTask({title:'开会'},date,{start_time:'16:00',end_time:'17:00'});
  const view = await dayView(date,date);
  expect(nextAppointment(view,930)?.slot?.id).toBe(slot.id);
  expect(nextAppointment(view,950)?.title).toBe('开会');
  expect(scheduleConflict(view,'15:30','16:00')).toContain('打电话');
  expect(scheduleConflict(view,'15:30','15:40')).toBeNull();
  expect(scheduleConflict(view,'15:40','16:00',slot.id)).toBeNull();
  expect(scheduleConflict(view,'15:50','16:20')).toContain('开会');
  expect(timedBlocks(view).busy.find(b => b.id===slot.id)).toMatchObject({start:940,end:940});
});

it('完成截止目标后从执行列表移除，但仍在完成件数中', async () => {
  const goal = (await saveDeadlineTask({title:'完成项目计划'},date))!;
  await planTask(goal.row.id,date);
  await finishDeadlineTask(goal.row.id,date);
  const view = await dayView(date,date);
  expect(view.list_rows).toHaveLength(0);
  expect(view.metrics.item_done_cnt).toBe(1);
});

it('高级和批量排期以手机实际日期为准，保留相对时间和用时', () => {
  const wall = '2026-12-21';
  expect(planTarget('明晚八点打球', '2026-12-22',wall,4,930)).toMatchObject({date:'2026-12-22',start_time:'20:00'});
  expect(planTarget('半小时后跑步30分钟',date,wall,4,930)).toMatchObject({date:wall,start_time:'16:00',end_time:'16:30',title:'跑步'});
  expect(planTarget('明天凌晨一点看书',date,wall,4,930)?.date).toBe(wall);
});

it('撤销置顶或同级提前只还原当前行', () => {
  expect(restorePosition(['甲','乙'],[], '甲')).toEqual(['乙']);
  expect(restorePosition(['丙','乙','甲'],['甲','乙'],'乙')).toEqual(['丙','甲','乙']);
});
