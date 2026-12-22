import { beforeEach, expect, it } from 'vitest';
import { installKb } from '../kb/loader';
import { addDays, todayISO } from '../core/date';
import { kbJson } from './testutil';
import { all, clearAll, get } from './db';
import { commitQuickLog, dayView, startTimer } from './day';
import { confirmDay, ruleOutcome } from './diff';
import { planNewTask, planTask } from './task';
import { retime, timedBlocks } from './timeline';

const date = addDays(todayISO(), 1);
const edit = { start: 990, minutes: 30, priority: 'must' as const, remind: '16:10' };
beforeEach(async () => {
  await clearAll();
  await installKb(true, kbJson());
});

it('清单原地排期，保留提醒和优先级，撤销恢复原始记录', async () => {
  const result = await planNewTask({title:'复习概率论'}, date, { priority:'must', remind_at:'16:10' });
  const original = (await all('plan_slot'))[0];
  const saved = await retime(result.slot!,edit);
  expect(saved?.slot).toMatchObject({ id:original.id, planned_mode:'timed', start_time:'16:30',end_time:'17:00',priority:'must',remind_at:'16:10' });
  expect(await all('task')).toHaveLength(1);
  expect((await dayView(date,date)).list_rows).toHaveLength(0);
  await saved?.revert();
  expect(await all('plan_slot')).toEqual([original]);
});
it('调整后的旧撤销不能覆盖新修改，重复时段拒绝写入', async () => {
  const slot = (await planNewTask({title:'写报告'}, date)).slot!;
  await planTask(slot.task_id!,date,{start_time:'16:30',end_time:'17:00'});
  expect(await retime(slot,edit)).toBeNull();
  const first = (await retime(slot,{...edit,start:960}))!;
  const next = (await retime(first.slot,{...edit,start:945}))!;
  await first.revert();
  expect((await get('plan_slot',slot.id))?.start_time).toBe('15:45');
  await next.revert();
  expect((await get('plan_slot',slot.id))?.start_time).toBe('16:00');
});
it('已完成、计时中、已结账的格子不能拖动',async () => {
  const a = (await planNewTask({title:'计划一'}, date)).slot!;
  const b = (await planNewTask({title:'计划二'}, date)).slot!;
  const c = (await planNewTask({title:'计划三'}, date)).slot!;
  await ruleOutcome({plan_slot_id:a.id, state:'done',date,task_id:a.task_id});
  expect(await retime(a,edit)).toBeNull();
  await startTimer(b.id);
  expect(await retime(b,edit)).toBeNull();
  await confirmDay(date,date);
  expect(await retime(c,edit)).toBeNull();
});
it('同一计划有多条实录，在对照列独立还原，单列仍只占一格',async () => {
  const slot = (await planNewTask({title:'读书'},date,{start_time:'14:00',end_time:'15:00'})).slot!;
  for (const start of [840,870]) await commitQuickLog({date, text:'读书',task_id:slot.task_id,start_min:start,end_min:start+20,minutes:20});
  const day = await dayView(date,date);
  const {plans,actual} = timedBlocks(day);
  expect(plans).toHaveLength(1);
  expect(actual.map(b=>b.start).sort()).toEqual([840,870]);
  expect(new Set(actual.map(b=>b.id)).size).toBe(2);
  expect(day.blocks).toHaveLength(1);
});
