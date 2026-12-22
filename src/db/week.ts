import type { IDBPTransaction } from 'idb';
import type { DayDiffDB, StoreName } from './db';
import type { PlanSlotRow } from '../types';
import { addDays, isValidDate, parseHM } from '../core/date';
import { conflictsWith, duration, minutesInBook, type Busy } from '../core/timeline';
import { asSlot, transact, markReportsChanged, type SlotRow } from './db';
import { dayView, type ListRow } from './day';
import { timedBlocks } from './timeline';

async function planDay(date:string) {
  const v=await dayView(date);
  const timed:ListRow[]=v.blocks.flatMap(b=>b.kind==='plan' && b.slot ? [{slot:b.slot,task:b.task ?? null,item:b.item}] : []);
  const all=[...v.list_rows,...timed];
  const pending=all.filter(r=>!r.item || ['unknown','partial'].includes(r.item.bucket));
  const minutes=pending.reduce((sum,r)=>sum+Math.max(0,(r.slot.minutes ?? 0)-(r.item?.actual_min ?? 0)),0);
  return {date,minutes,capacity:v.capacity_min,unestimated:pending.filter(r=>!r.slot.minutes).length,
    settled:v.settled,ids:new Set(all.map(r=>r.slot.task_id)),cut:v.cut_hour,busy:timedBlocks(v).busy,
    movable:pending.filter(r=>r.task && r.slot.id!==v.timer?.slot_id && r.slot.source==='manual' &&
      !r.item?.actual_min && (!r.item || r.item.bucket==='unknown') && !r.task.hold && r.slot.priority!=='must')};
}

export function weekPlan(start:string) {
  return Promise.all(Array.from({length:7},(_,i)=>planDay(addDays(start,i))));
}
type Day=Awaited<ReturnType<typeof planDay>>;
export type Move={slot:PlanSlotRow;date:string};
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);

function span(s:PlanSlotRow,cut:number,title:string):Busy | null {
  if (!s.start_time) return null;
  const start=minutesInBook(parseHM(s.start_time),cut);
  return {id:s.id,title,start,end:start+(s.end_time ? duration(parseHM(s.start_time),parseHM(s.end_time)) : s.minutes || 1)};
}

export function previewMoves(days:Day[],moves:Move[]) {
  const changes=days.map(d=>({...d,after:d.minutes,unknown:d.unestimated,occupied:[...d.busy],tasks:new Set(d.ids)}));
  const errors:string[]=[];
  const used=new Set<string>();
  for (const {slot:s,date} of moves) {
    const from=changes.find(d=>d.date===s.date), to=changes.find(d=>d.date===date);
    const r=from?.movable.find(x=>x.slot.id===s.id);
    if (!from || !to || !r?.task || !same(r.slot,s) || from.settled || to.settled || s.date>=date || used.has(s.id)) {
      errors.push('排期已变化或日期不可用'); continue;
    }
    used.add(s.id);
    const title=r.task.title;
    const clock=span(s,to.cut,title);
    const overlap=clock && to.occupied.find(b=>conflictsWith(clock,b));
    const problem=to.tasks.has(s.task_id) ? '当天已有安排' : r.task.due_date && date>r.task.due_date ? '超过截止日' :
      clock && clock.end>to.cut*60+1440 ? '时段跨过日切' : overlap ? '与「'+overlap.title+'」时间冲突' : '';
    if (problem) {errors.push(title+' · '+date.slice(5)+' '+problem);continue;}
    if (clock) to.occupied.push(clock);
    to.tasks.add(s.task_id);
    from.after-=s.minutes ?? 0;
    to.after+=s.minutes ?? 0;
    if (!s.minutes) {from.unknown--;to.unknown++;}
  }
  return {errors,changes:changes.filter(d=>d.minutes!==d.after || d.unestimated!==d.unknown)};
}

// 优先保留固定、重要、临期和反复改期的安排，只建议移动有估时的普通清单项。
export function balanceDay(days:Day[],index:number) {
  const from=days[index];
  const proposed:Move[]=[];
  if (!from || from.settled) return proposed;
  let excess=from.minutes-from.capacity;
  const candidates=from.movable.filter(r=>r.slot.minutes && !r.slot.start_time &&
    (!r.slot.priority || r.slot.priority==='normal') && r.task && r.task.shift_count<2 &&
    (!r.task.due_date || r.task.due_date>addDays(from.date,1)));
  const targets=days.slice(index+1).filter(d=>!d.settled).map(d=>({...d,space:d.capacity-d.minutes,used:new Set(d.ids)}));
  while (excess>0 && candidates.length) {
    let best:{row:ListRow;target:typeof targets[number];cost:number}|undefined;
    for (const row of candidates) {
      const size=row.slot.minutes!;
      for (const target of targets) {
        if (target.space<size || target.used.has(row.slot.task_id) || row.task?.due_date && row.task.due_date<target.date) continue;
        const cost=Math.abs(excess-size)+target.unestimated*5;
        if (!best || cost<best.cost || cost===best.cost && target.date<best.target.date) best={row,target,cost};
      }
    }
    if (!best) break;
    const {row,target}=best;
    proposed.push({slot:row.slot,date:target.date});
    excess-=row.slot.minutes!;
    target.space-=row.slot.minutes!;
    target.used.add(row.slot.task_id);
    candidates.splice(candidates.indexOf(row),1);
  }
  return proposed;
}

export function moveBatch(preview:PlanSlotRow[],date:string) {
  return applyMoves(preview.map(slot=>({slot,date})));
}

export async function applyMoves(moves:Move[],preview?:Day[],allowOverload=false) {
  if (!moves.length || moves.some(m=>!isValidDate(m.date))) throw Error('请选择安排和目标日期');
  const dates=[...new Set(moves.flatMap(m=>[m.slot.date,m.date]))];
  const stores=['plan_slot','task','setting','outcome','log_entry','diff_report','routine'] as const;
  const problem='排期已变化，请重新查看，整批未移动';
  // 读取预览与落库之间，其他窗口可能改动时间轴。写事务内再次核对相关记录。
  const signature=async (tx:IDBPTransaction<DayDiffDB,StoreName[],'readonly'|'readwrite'>)=>{
    const input=[];
    for (const date of dates) {
      input.push(await tx.objectStore('plan_slot').index('by_date').getAll(date),
        await tx.objectStore('log_entry').index('by_date').getAll(date),
        await tx.objectStore('outcome').index('by_date_state').getAll(IDBKeyRange.bound([date,''],[date,'\uffff'])));
    }
    input.push(await tx.objectStore('routine').getAll());
    for (const key of ['day_cut_hour','plan_capacity_per_day','anchor_date','week_starts_on_monday']) input.push(await tx.objectStore('setting').get(key));
    return JSON.stringify(input);
  };
  const before=await transact([...stores],'readonly',tx=>signature(tx));
  const fresh=await Promise.all(dates.map(planDay));
  const check=previewMoves(fresh,moves);
  if (check.errors.length) throw Error(check.errors[0]);
  const totals=(days:Day[])=>previewMoves(days,moves).changes.map(d=>[d.date,d.minutes,d.after,d.capacity,d.unknown]).sort();
  if (preview && !same(totals(preview),totals(fresh))) throw Error(problem);
  if ((!preview || !allowOverload) && check.changes.some(d=>d.after>d.capacity && d.after>d.minutes)) throw Error('目标日将超出可用时间，请重新分配');
  const pairs=await transact([...stores],'readwrite',async tx=>{
    if (await signature(tx)!==before) throw Error(problem);
    const slots=tx.objectStore('plan_slot'),tasks=tx.objectStore('task');
    const timer=(await tx.objectStore('setting').get('timer_active'))?.value;
    const stamp=new Date().toISOString();
    const batch=[];
    for (const date of dates) if ((await tx.objectStore('diff_report').get(date))?.confirmed_at) throw Error(problem);
    for (const {slot:p,date} of moves) {
      const s=await slots.get(p.id);
      if (!s?.task_id || s.date>=date || s.routine_id || s.shifted_to_date || s.source!=='manual' ||
        s.priority==='must' || !same(s,p) || timer && JSON.parse(timer).slot_id===s.id ||
        await tx.objectStore('outcome').get(s.id) ||
        (await tx.objectStore('log_entry').index('by_task').getAll(s.task_id)).some(l=>l.date===s.date) ||
        (await slots.index('by_task').getAll(s.task_id)).some(x=>x.date===date)) throw Error(problem);
      const t=await tasks.get(s.task_id);
      if (!t || t.hold || t.deadline_completed_on || t.state==='done' || t.state==='dropped' || t.due_date && t.due_date<date) throw Error(problem);
      const target=asSlot({...s,id:'p_'+crypto.randomUUID(),date,shifted_from_id:s.id,created_at:stamp,updated_at:stamp});
      const source={...s,shifted_to_date:date};
      await slots.add(target);
      await slots.put(source);
      await tasks.put({...t,shift_count:t.shift_count+1,updated_at:stamp});
      batch.push({s,source,target,old:t});
    }
    await markReportsChanged(tx,...dates);
    return batch;
  });
  return {revert:()=>transact([...stores],'readwrite',async tx=>{
    const slots=tx.objectStore('plan_slot'),tasks=tx.objectStore('task');
    const timer=(await tx.objectStore('setting').get('timer_active'))?.value;
    const unchanged=async (s:SlotRow)=>same(s,await slots.get(s.id)) &&
      !(await tx.objectStore('diff_report').get(s.date))?.confirmed_at && !await tx.objectStore('outcome').get(s.id);
    for (const {target,source} of pairs) {
      if (!await unchanged(target) || !await unchanged(source) || timer && JSON.parse(timer).slot_id===target.id ||
        (await tx.objectStore('log_entry').index('by_task').getAll(target.task_id!)).some(l=>l.date===target.date)) return;
    }
    for (const {s,target,old} of [...pairs].reverse()) {
      await slots.delete(target.id);
      await slots.put(s);
      const task=await tasks.get(s.task_id!);
      if (task) await tasks.put({...task,shift_count:Math.max(0,task.shift_count-1),
        updated_at:task.updated_at===target.created_at ? old.updated_at : task.updated_at});
    }
    await markReportsChanged(tx,...dates);
  })};
}
