import { beforeEach, expect, it,vi } from 'vitest';
import { addDays } from '../core/date';
import { cycleStatus, recognizeGoal, targetStatus, taskAlarms } from '../core/management';
import { installKb } from '../kb/loader';
import { kbJson } from './testutil';
import { all, clearAll, get } from './db';
import { dayView, pauseTimer, purgeSlot, startTimer, stopTimer, timerState } from './day';
import { openLoops, previewDay, ruleOutcome, settleDay } from './diff';
import {loadReportActivity} from './reportActivity';
import { changeTask, createManaged, taskIndex } from './management';
import { planNewTask, planTask } from './task';
import { buildSnapshot, parseSnapshot, restoreSnapshot, snapshotJson } from './portable';
import { restoreRemoved, trashList } from './trash';
import { weekPlan,moveBatch } from './week';

const book='2026-12-21', next=addDays(book,1), due=addDays(book,3);
beforeEach(async()=>{await clearAll(); await installKb(true,kbJson());});
const list = ()=>taskIndex(book,book);
const make = async (title='读书')=>(await planNewTask({title},book,{minutes:30})).slot!;
const done = (s:Awaited<ReturnType<typeof make>>,state:'partial'|'done'|'missed'='done')=>ruleOutcome({plan_slot_id:s.id,date:s.date,task_id:s.task_id,state});

it('待安排不生成计划、欠账或每日分母，恢复后撤销原样返回',async()=>{
  const {row}=await createManaged('买牙膏');
  expect(await openLoops(next)).toEqual([]);
  expect((await previewDay(book)).metrics.item_planned_cnt).toBe(0);
  const result=await changeTask(row,{action:'resume',date:book},book,book);
  expect((await dayView(book,book)).list_rows).toHaveLength(1);
  await result.revert();
  expect((await list())[0].status).toBe('有空再做');
  expect(await all('plan_slot')).toHaveLength(0);
});

it('同名独立，做成的普通事项归档，目标继续',async()=>{
  const s=await make();
  await done(s);
  await createManaged('读书',{target:{total:50,unit:'页'}},undefined,false);
  const rows=await list();
  expect(rows.filter(x=>x.done)).toHaveLength(1);
  expect(rows.filter(x=>x.goal && !x.archived)).toHaveLength(1);
  expect(await openLoops(next)).toHaveLength(0);
});

it('等待撤销恢复原排期，不增加顺延次数，过期跟进只列一条',async()=>{
  const s=await make();
  await planTask(s.task_id!,next);
  const [r]=await list();
  await expect(changeTask(r.t,{action:'hold',kind:'waiting',preview:r.removable.slice(0,1)},book,book)).rejects.toThrow();
  const held=await changeTask(r.t,{action:'hold',kind:'waiting',follow:next,preview:r.removable},book,book);
  expect(await all('plan_slot')).toHaveLength(0);
  expect(held.row.shift_count).toBe(0);
  expect((await taskIndex(due,due)).filter(x=>x.follow)).toHaveLength(1);
  expect(await openLoops(due)).toHaveLength(0);
  await held.revert();
  expect(await all('plan_slot')).toHaveLength(2);
});

it('已有判定保留，不能误删，恢复已有排期不重复',async()=>{
  const s=await make();
  await done(s,'partial');
  const [r]=await list();
  expect(r.removable).toEqual([]);
  const held=await changeTask(r.t,{action:'hold',kind:'paused',preview:[]},book,book);
  expect((await previewDay(book)).items[0].bucket).toBe('partial');
  const result=await changeTask(held.row,{action:'resume',date:book},book,book);
  expect(result.added).toBeUndefined();
  expect(await all('plan_slot')).toHaveLength(1);
});

it('已结账没做完只续排一次，等待、补进展与结束均不改历史',async()=>{
  const s=await make();
  await done(s,'partial');
  await settleDay(book,{confirm:true,rolloverTo:next,reviewAt:new Date(book+'T21:00:00')});
  const report=await get('diff_report',book);
  const [r]=await taskIndex(next,next);
  expect(r.removable).toHaveLength(1);
  const held=await changeTask(r.t,{action:'hold',kind:'waiting',preview:r.removable},next,next);
  const progress=await changeTask(held.row,{action:'progress',entry:{date:book,at:new Date().toISOString(),note:'已写初稿'}},next,next);
  await changeTask(progress.row,{action:'finish',preview:[]},next,next);
  expect(await get('diff_report',book)).toEqual(report);
  expect((await all('plan_slot')).map(p=>p.id)).toEqual([s.id]);
});

it('完成目标只取一条本日凭据，未来排期收起，进展单独统计',async()=>{
  const s=await make();
  await planTask(s.task_id!,book,{start_time:'10:00'});
  await planTask(s.task_id!,next);
  const [r]=await list();
  const progress=await changeTask(r.t,{action:'progress',entry:{date:book,note:'初稿完成',at:new Date().toISOString()}},book,book);
  const finished=await changeTask(progress.row,{action:'finish',preview:r.removable},book,book);
  expect((await previewDay(book)).metrics.item_done_cnt).toBe(1);
  expect((await previewDay(next)).metrics.item_planned_cnt).toBe(0);
  expect((await dayView(next,book)).list_rows).toHaveLength(0);
  const report=await loadReportActivity([],book,next,[]);
  expect(report.progress[0].count).toBe(1);
  expect(report.achievements).toHaveLength(1);
  await finished.revert();
  expect((await dayView(next,book)).list_rows).toHaveLength(1);
});

it('新字段备份往返两次，非法规则拒绝导入',async()=>{
  const {row}=await createManaged('读书',{target:{total:80,unit:'页'},due_date:due,alerts:[3,1]});
  const saved=await changeTask(row,{action:'progress',entry:{amount:20,note:'继续第二章',date:book,at:new Date().toISOString()}},book,book);
  expect(targetStatus(saved.row,book)?.hint).toContain('15 页');
  const snap=await buildSnapshot();
  for (let i=0;i<2;i++) await restoreSnapshot(parseSnapshot(snapshotJson(snap)));
  expect(targetStatus((await list())[0].t,book)?.value).toBe(20);
  expect(()=>parseSnapshot(snapshotJson(snap).replace('"total":80','"total":-1').replace('"total": 80','"total": -1'))).toThrow();
});

it('提醒按日合并，跟进与截止去重，结束后取消',async()=>{
  const {row}=await createManaged('提交',{due_date:due,alerts:[3,0]});
  const t={...row,hold:{kind:'waiting' as const,follow:book}};
  const other=await createManaged('另一件',{due_date:book,alerts:[0]});
  const alarms=taskAlarms([t,other.row],book);
  expect(alarms).toHaveLength(2);
  expect(alarms[0].ids).toHaveLength(2);
  expect(taskAlarms([{...t,deadline_completed_on:book}],book)).toEqual([]);
});

it('每月月底按最后一天，周期从完成日开始，周目标按不同排期统计',()=>{
  expect(cycleStatus({type:'calendar',start:book,value:31},[],'2027-02-28').label).toContain('02-28 / 03-31 / 04-30');
  expect(cycleStatus({type:'interval',start:book,value:14},[book],next).due).toBe(false);
  expect(cycleStatus({type:'week',start:book,value:2},[book,book],next).due).toBe(false);
  expect(recognizeGoal('每周跑步三次',book)?.cycle?.value).toBe(3);
  expect(recognizeGoal('读完 300 页',book)?.target?.total).toBe(300);
  expect(recognizeGoal('每月32日',book)).toBeUndefined();
});

it('灵活频次以确认完成为准，不因重复读取而增加次数',async()=>{
  const {row}=await createManaged('每周两次阅读',{cycle:{type:'week',value:2,start:book}},undefined,false);
  const a=(await planTask(row.id,book)).slot!;
  const b=(await planTask(row.id,book,{start_time:'19:00'})).slot!;
  await done(a);
  expect((await list())[0].cycle?.label).toContain('1 / 2');
  await done(b);
  expect((await list())[0].cycle?.due).toBe(false);
  expect((await list())[0].cycle?.label).toContain('2 / 2');
  expect((await dayView(next,next)).list_rows).toHaveLength(0);
});

it('步骤只有一层，子任务独立完成，父任务仍未结束',async()=>{
  const {row}=await createManaged('装修');
  const child=await createManaged('买漆',{},row);
  await expect(createManaged('多余层级',{},child.row)).rejects.toThrow();
  await changeTask(child.row,{action:'finish',preview:[]},book,book);
  expect((await list()).find(x=>x.t.id===row.id)?.done).toBe(false);
});

it('回收站还原和撤销不重复，已结账原日受保护',async()=>{
  const slot=await make();
  await purgeSlot(slot.id);
  expect(await trashList()).toHaveLength(1);
  const restored=await restoreRemoved(slot.id);
  await expect(restoreRemoved(slot.id)).rejects.toThrow();
  await restored.revert();
  expect(await all('plan_slot')).toHaveLength(0);
  await settleDay(book,{confirm:true,reviewAt:new Date(book+'T21:00:00')});
  await expect(restoreRemoved(slot.id)).rejects.toThrow();
});

it('七天分开统计时长与未知数，冲突整批回滚，可整批撤销',async()=>{
  const a=await make(),b=await make('打球');
  await planNewTask({title:'未估时'},book);
  const days=await weekPlan(book);
  expect(days).toHaveLength(7);
  expect(days[0]).toMatchObject({minutes:60,unestimated:1});
  const second=await planTask(b.task_id!,next);
  await expect(moveBatch([a,b],next)).rejects.toThrow();
  expect((await get('plan_slot',a.id))?.shifted_to_date).toBeUndefined();
  await second.revert!();
  const moved=await moveBatch([a,b],next);
  expect((await dayView(next,next)).list_rows).toHaveLength(2);
  await moved.revert();
  expect((await dayView(next,next)).list_rows).toHaveLength(0);
});

it('计时暂停时不能转等待，去除插入时间，多段只算一个事件',async()=>{
  const s=await make();
  vi.useFakeTimers({toFake:['Date']});
  try {
    const now=(hm:string)=>vi.setSystemTime(new Date(book+'T'+hm+':00'));
    now('10:00');
    const timer=await startTimer(s.id);
    now('10:10');
    await pauseTimer(timer!);
    const [r]=await list();
    await expect(changeTask(r.t,{action:'hold',kind:'waiting',preview:r.removable},book,book)).rejects.toThrow('计时');
    now('10:30');
    await pauseTimer((await timerState())!);
    now('10:35');
    expect((await stopTimer())?.minutes).toBe(15);
    expect((await previewDay(book)).items[0].actual_min).toBe(15);
    expect((await previewDay(book)).metrics.item_planned_cnt).toBe(1);
  } finally {vi.useRealTimers();}
});
