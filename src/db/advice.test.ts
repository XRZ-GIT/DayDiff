import { beforeEach, expect, it } from 'vitest';
import { installKb } from '../kb/loader';
import { kbJson } from './testutil';
import { all, clearAll, get, put, settingSet } from './db';
import { commitQuickLog } from './day';
import { planNewTask, planTask, createTask } from './task';
import { previewDay, ruleOutcome } from './diff';
import { saveActivityGroup } from './reportActivity';
import { applyMoves, balanceDay, previewMoves, weekPlan } from './week';
import { adviceData } from './advice';
import { estimateFor, related } from '../core/advice';
import { addDays } from '../core/date';
import { taskIndex } from './management';
import { reviewReason } from '../ui/TaskAdvice';

const book='2027-01-11', next=addDays(book,1), later=addDays(book,2);
beforeEach(async()=>{await clearAll(); await installKb(true,kbJson());});
const plan=async(title:string,minutes:number,date=book)=>(await planNewTask({title},date,{minutes})).slot!;
const at=async(title:string,date:string,start:string,end?:string)=>(await planNewTask({title},date,{start_time:start,end_time:end})).slot!;

it('相近名称和相同目标分开表达，不越过单独展示、不同目标或不同数量',()=>{
  expect(related({title:'购买牛奶'},{title:'买牛奶'})).toBe('可能重复');
  expect(related({title:'提交季度报告'},{title:'修改季度报告'})).toBe('目标相近');
  expect(related({title:'申请签证',group:'出行准备'},{title:'准备行李',group:'出行准备'})).toBe('同一目标');
  expect(related({title:'申请签证',group:'\0'},{title:'申请签证材料'})).toBeNull();
  expect(related({title:'整理客户报告1'},{title:'整理客户报告2'})).toBeNull();
  expect(related({title:'买咖啡',group:'采购'},{title:'购买咖啡',group:'日常'})).toBeNull();
  expect(related({title:'阅读学习资料'},{title:'不阅读学习资料'})).toBeNull();
});

it('按已确认的归组估时，合计同一日的计时片段，排除低可信度、当天和久远记录',async()=>{
  const {row}=await createTask({title:'跑步'});
  for (const [delta,minutes] of [[-4,15],[-4,15],[-3,40],[-2,50],[-1,120],[0,80],[-181,100]]) {
    const {log}=await commitQuickLog({task_id:row.id,text:row.title,date:addDays(book,delta),start_min:null,end_min:null,minutes});
    if (delta===-1) await put('log_entry',{...log,confidence:.4});
  }
  const undo=await saveActivityGroup(['跑步','慢跑训练'],'跑步训练');
  const read=async()=>adviceData(await all('task'),book);
  const result=await read();
  expect(estimateFor({title:'慢跑训练',group:'跑步训练'},result.samples)).toEqual({minutes:40,count:3,source:'同类'});
  expect(estimateFor({title:'跑步'},result.samples)?.source).toBe('同名');
  expect(estimateFor({title:'慢跑训练',group:'\0'},result.samples)).toBeNull();
  await undo();
  expect(estimateFor({title:'慢跑训练'},(await read()).samples)).toBeNull();
});

it('有实录但已判没做完，不拿半段时间当完整样本',async()=>{
  const date=addDays(book,-1);
  const slot=await plan('写周报',40,date);
  await commitQuickLog({task_id:slot.task_id,text:'写周报',date,start_min:null,end_min:null,minutes:5});
  await ruleOutcome({plan_slot_id:slot.id,date,task_id:slot.task_id,state:'partial'});
  expect((await adviceData(await all('task'),book)).samples).toHaveLength(0);
});

it('超额手动安排需要看过预览并主动接受，硬冲突不允许绕过',async()=>{
  await settingSet('plan_capacity_per_day','30');
  const s=await plan('书评',40);
  const days=await weekPlan(book);
  const moves=[{slot:s,date:next}];
  await expect(applyMoves(moves,days)).rejects.toThrow('超出');
  await expect(applyMoves(moves,undefined,true)).rejects.toThrow('超出');
  await applyMoves(moves,days,true);
  await expect(applyMoves(moves,days,true)).rejects.toThrow();
});

it('少于三次、用时差别过大的样本不给出估时',()=>{
  const task={title:'写总结'};
  const samples=[5,10,120].map(minutes=>({...task,minutes,date:book}));
  expect(estimateFor(task,samples.slice(0,2))).toBeNull();
  expect(estimateFor(task,samples)).toBeNull();
});

it('减负预览跨多天分配，保留重要、定时、无估时和临期安排，整批可撤销',async()=>{
  await settingSet('plan_capacity_per_day','60');
  await planNewTask({title:'紧急'},book,{priority:'must',minutes:10});
  await planNewTask({title:'重要'},book,{priority:'important',minutes:10});
  await at('会面',book,'11:00','11:20');
  await planNewTask({title:'临期',due_date:next},book,{minutes:20});
  await planNewTask({title:'不估时'},book);
  const a=await plan('读书',40),b=await plan('锻炼',30);
  const days=await weekPlan(book);
  const moves=balanceDay(days,0);
  expect(moves.map(m=>m.slot.id)).toEqual([a.id,b.id]);
  expect(moves.map(m=>m.date)).toEqual([next,later]);
  expect(previewMoves(days,moves).changes.map(d=>d.after)).toEqual([60,40,30]);
  expect(await all('plan_slot')).toHaveLength(7);
  const saved=await applyMoves(moves,days);
  expect((await previewDay(book)).items.filter(i=>i.bucket==='shifted')).toHaveLength(2);
  expect((await get('task',a.task_id!))?.shift_count).toBe(1);
  await saved.revert();
  expect(await all('plan_slot')).toHaveLength(7);
  expect((await get('task',a.task_id!))?.shift_count).toBe(0);
});

it('目标日时段、开始点和批内相互冲突都阻止改期，相邻时段允许保留时间',async()=>{
  const a=await at('写报告',book,'09:00','10:00');
  const b=await at('打电话',book,'09:30');
  await at('早会',next,'09:40','10:15');
  await at('交接',later,'10:00','11:00');
  const days=await weekPlan(book);
  expect(previewMoves(days,[{slot:a,date:next}]).errors[0]).toContain('早会');
  expect(previewMoves(days,[{slot:a,date:later},{slot:b,date:later}]).errors[0]).toContain('时间冲突');
  await expect(applyMoves([{slot:a,date:next}],days)).rejects.toThrow('冲突');
  await applyMoves([{slot:a,date:later}],days);
  expect((await all('plan_slot')).find(s=>s.shifted_from_id===a.id)?.start_time).toBe('09:00');
});

it('禁止超过截止日和同一任务重复排期，预览后新增安排整批退出',async()=>{
  const a=await plan('提交申请',25),b=await plan('整理资料',30);
  await planTask(a.task_id!,next);
  const due=(await planNewTask({title:'交稿',due_date:next},book)).slot!;
  const days=await weekPlan(book);
  const errors=previewMoves(days,[{slot:a,date:next},{slot:due,date:later}]).errors;
  expect(errors).toHaveLength(2);
  await plan('新安排',20,later);
  await expect(applyMoves([{slot:a,date:later},{slot:b,date:next}],days)).rejects.toThrow();
  expect((await get('plan_slot',b.id))?.shifted_to_date).toBeUndefined();
});

it('批量撤销遇到已判定的目标格不拆散整批',async()=>{
  const a=await plan('申请',20),b=await plan('整理',20);
  const batch=await applyMoves([{slot:a,date:next},{slot:b,date:later}]);
  const target=(await all('plan_slot')).find(s=>s.shifted_from_id===a.id)!;
  await ruleOutcome({plan_slot_id:target.id,task_id:target.task_id,date:next,state:'done'});
  await batch.revert();
  expect(await all('plan_slot')).toHaveLength(4);
  expect((await get('outcome',target.id))?.state).toBe('done');
});

it('积压整理区分未完成、没做和正常顺延，已有安排不催',async()=>{
  const a=await plan('整理资料',30,addDays(book,-2));
  const b=(await planTask(a.task_id!,addDays(book,-1))).slot!;
  for (const slot of [a,b]) await ruleOutcome({plan_slot_id:slot.id,task_id:slot.task_id,date:slot.date,state:'partial'});
  const read=async()=>reviewReason((await taskIndex(book,book))[0],book);
  expect(await read()).toContain('2 次没做完');
  for (const slot of [a,b]) await ruleOutcome({plan_slot_id:slot.id,task_id:slot.task_id,date:slot.date,state:'missed'});
  expect(await read()).toContain('2 次明确没做');
  await planTask(a.task_id!,next);
  expect(await read()).toBe('');
});
