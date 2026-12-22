import type { OutcomeRow, TaskRow } from '../types';
import { asSlot, markReportsChanged, transact, type SlotRow } from './db';
import { isValidDate } from '../core/date';

export const trashKey = (id:string) => 'trash:plan:'+id;
interface Removed { cur:SlotRow; outcome?:OutcomeRow; before?:TaskRow; expires:number }
const stores = ['plan_slot','outcome','task','diff_report','setting','log_entry'] as const;
function read(value:string):Removed|null {
  try {
    const r = JSON.parse(value) as Removed;
    if (r.cur.id && isValidDate(r.cur.date) && asSlot(r.cur).uq_key === r.cur.uq_key &&
      (!r.outcome || r.outcome.plan_slot_id === r.cur.id) &&
      (!r.before || r.before.id === r.cur.task_id) && Number.isFinite(r.expires)) return r;
  } catch { /* 旧备份的无效回收记录不还原。 */ }
  return null;
}

export function trashList() {
  return transact(['setting','task'],'readwrite',async tx=>{
    const settings = tx.objectStore('setting');
    const items = await settings.getAll(IDBKeyRange.bound(trashKey(''),trashKey('\uffff')));
    const list = [];
    for (const item of items) {
      const saved = read(item.value);
      if (!saved || saved.expires <= Date.now()) { await settings.delete(item.key); continue; }
      const task = saved.cur.task_id ? await tx.objectStore('task').get(saved.cur.task_id) : null;
      list.push({...saved,title:task?.title ?? '未命名安排'});
    }
    return list.sort((a,b)=>b.expires-a.expires);
  });
}

export async function restoreRemoved(id:string) {
  const restored = await transact([...stores],'readwrite',async tx=>{
    const settings = tx.objectStore('setting'), slots = tx.objectStore('plan_slot'), tasks = tx.objectStore('task');
    const item = await settings.get(trashKey(id));
    const saved = item && read(item.value);
    if (!saved || saved.expires <= Date.now() || saved.cur.id !== id) throw Error('已恢复或超出保留期');
    const {cur, outcome,before} = saved;
    if ((await tx.objectStore('diff_report').get(cur.date))?.confirmed_at) throw Error('原日期已结账，不能改写');
    if (await slots.get(id) || await slots.index('uq').getKey(cur.uq_key) || await tx.objectStore('outcome').get(id)) throw Error('原排期已存在或冲突');
    const task = cur.task_id ? await tasks.get(cur.task_id) : undefined;
    if (cur.task_id && (!task || task.hold || task.deadline_completed_on || ['done','dropped'].includes(task.state))) throw Error('请先检查事务状态');
    const next = task && task.state === 'someday' && before ? {...task,state:before.state} : undefined;
    if (next) await tasks.put(next);
    await slots.add(cur);
    if (outcome) await tx.objectStore('outcome').add(outcome);
    await settings.delete(item.key);
    await markReportsChanged(tx,cur.date);
    return {cur,outcome,task,next,item};
  });
  return {revert:()=>transact([...stores],'readwrite',async tx=>{
    const {cur,outcome,task,next,item} = restored;
    const timer = (await tx.objectStore('setting').get('timer_active'))?.value;
    const slots = tx.objectStore('plan_slot');
    if (JSON.stringify(cur)!==JSON.stringify(await slots.get(id)) || timer && JSON.parse(timer).slot_id===id ||
      (await tx.objectStore('diff_report').get(cur.date))?.confirmed_at ||
      JSON.stringify(outcome)!==JSON.stringify(await tx.objectStore('outcome').get(id)) ||
      task && JSON.stringify(next ?? task)!==JSON.stringify(await tx.objectStore('task').get(task.id))) return;
    await slots.delete(id);
    if (outcome) await tx.objectStore('outcome').delete(id);
    if (next && task) await tx.objectStore('task').put(task);
    await tx.objectStore('setting').put(item);
    await markReportsChanged(tx,cur.date);
  })};
}
