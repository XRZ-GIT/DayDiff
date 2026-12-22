import type { HoldKind, TaskRow, TaskProgress, OutcomeState } from '../types';
import { addDays, isValidDate, localISODate } from '../core/date';
import { normalize } from '../core/normalize';
import { cycleStatus, holdLabels, isEnded, validOptions } from '../core/management';
import { all, markReportsChanged, transact, weekStartsOnMonday, type SlotRow } from './db';
import { previewDay, reportItems } from './diff';
import { draftPlanSlot, newTaskRow, scoreTask } from './task';

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const conflict = '安排已发生变化，请刷新后重试';
const stores = ['task','plan_slot','setting','log_entry','outcome','diff_report'] as const;
type Options = Pick<TaskRow,'notes'|'due_date'|'target'|'cycle'|'alerts'>;

export async function createManaged(title: string, options: Partial<Options> = {}, parent?: TaskRow, later = true) {
  if (!title.trim() || parent?.parent_id || parent && isEnded(parent)) throw Error('请检查名称或所属目标');
  const { row } = await scoreTask(newTaskRow({ title:title.trim(), parent_id:parent?.id }), {persist:false});
  const task: TaskRow = { ...row, ...options, managed_step:!!parent, deadline_tracked:!!options.due_date,
    ...(later ? {state:'someday', hold:{kind:'later'}} : {state:'ready'}) };
  if (!validOptions(task) || task.due_date && !isValidDate(task.due_date)) throw Error('请检查目标设置');
  await transact(['task'],'readwrite',async tx => {
    const tasks = tx.objectStore('task');
    if (parent && !same(parent,await tasks.get(parent.id))) throw Error(conflict);
    await tasks.add(task);
  });
  return { row:task, revert: () => transact([...stores],'readwrite',async tx => {
    const tasks = tx.objectStore('task');
    if (!same(task,await tasks.get(task.id)) || await tasks.index('by_parent').count(task.id) ||
      await tx.objectStore('plan_slot').index('by_task').count(task.id) ||
      await tx.objectStore('log_entry').index('by_task').count(task.id)) return;
    await tasks.delete(task.id);
  }) };
}

export type TaskChange =
  | { action:'progress'; entry:TaskProgress }
  | { action:'edit'; options:Partial<Options> }
  | { action:'hold'; kind:HoldKind; follow?:string; preview:SlotRow[] }
  | { action:'finish'; preview:SlotRow[] }
  | { action:'resume'; date?:string };

export async function changeTask(before: TaskRow, change:TaskChange, book:string, wall = localISODate()) {
  // 标题或时间匹配到的实录也受保护，即使实录没有直接绑定事务。
  const matched = change.action === 'hold' || change.action === 'finish' ?
    new Set((await previewDay(book)).items.filter(i=>i.log_ids.length).map(i=>i.plan_slot_id)) : new Set();
  const result = await transact([...stores],'readwrite',async tx => {
    const tasks = tx.objectStore('task'), slots = tx.objectStore('plan_slot');
    const t = await tasks.get(before.id);
    if (!t || !same(t,before)) throw Error(conflict);
    if (isEnded(t) && change.action !== 'progress') throw Error('事务已经结束');
    const stamp = new Date().toISOString();
    const row:TaskRow = {...t,updated_at:stamp};
    let removed:SlotRow[] = [];
    const touched = new Set<string>();
    let added:SlotRow | undefined;
    const existing = await slots.index('by_task').getAll(t.id);
    if (change.action === 'progress') {
      const p = change.entry;
      if (!p.note.trim() && !p.amount && !p.reason || p.amount && !t.target || p.date > book) throw Error('请检查进展内容和日期');
      row.progress = [...(t.progress ?? []),p];
    } else if (change.action === 'edit') {
      Object.assign(row,change.options);
      if (change.options.due_date !== undefined) row.deadline_tracked = !!row.due_date;
      if ((row.target || row.cycle) && row.state==='vague') row.state='ready';
      if (!row.due_date) row.alerts = undefined;
      if (row.target?.unit !== t.target?.unit && t.progress?.some(p => p.amount)) throw Error('已记数量，不能更换单位或移除总量');
    } else if (change.action === 'resume') {
      const d = change.date;
      if (d) {
        if (!isValidDate(d) || d < book || (await tx.objectStore('diff_report').get(d))?.confirmed_at) throw Error('请选择未结账的日期');
        const day = existing.filter(s => s.date === d && !s.shifted_to_date);
        if (!day.length) {
          added = draftPlanSlot(t,d,{},stamp);
          if (await slots.index('uq').getKey(added.uq_key)) throw Error('当天已有顺延凭据，请选其他日期');
          await slots.add(added);
        }
      }
      row.hold = undefined;
      row.state = 'ready';
    } else {
      const timer = (await tx.objectStore('setting').get('timer_active'))?.value;
      if (timer && JSON.parse(timer).task_id === t.id) throw Error('请先结束计时');
      const logged = new Set((await tx.objectStore('log_entry').index('by_task').getAll(t.id)).map(l => l.date));
      for (const s of existing) {
        if (matched.has(s.id) || s.date < book || s.shifted_to_date || s.routine_id || logged.has(s.date) ||
          (await tx.objectStore('diff_report').get(s.date))?.confirmed_at || await tx.objectStore('outcome').get(s.id)) continue;
        removed.push(s);
      }
      const ordered = (rows:SlotRow[]) => [...rows].sort((a,b) => a.id.localeCompare(b.id));
      if (!same(ordered(removed),ordered(change.preview))) throw Error(conflict);
      if (change.action === 'finish') {
        // 同日选一条作为完成凭据，未来格在执行视图收起，原始排期仍可追溯。
        removed = [];
        for (const s of existing) if (s.date >= book && !(await tx.objectStore('diff_report').get(s.date))?.confirmed_at) touched.add(s.date);
      }
      for (const s of removed) await slots.delete(s.id);
      if (change.action === 'hold') {
        if (change.follow && change.follow < wall) throw Error('跟进日期不能早于今天');
        row.hold = {kind:change.kind,follow:change.follow};
        row.state = 'someday';
      } else {
        row.hold = undefined;
        if (row.deadline_tracked) {
          row.deadline_completed_on = wall;
          row.deadline_completed_ledger = book;
        } else {
          row.finished_book = book;
          row.state = 'done';
        }
      }
    }
    if (!validOptions(row) || row.due_date && !isValidDate(row.due_date)) throw Error('请检查日期、数量和重复规则');
    await tasks.put(row);
    const dates = [...touched,...removed.map(s => s.date),added?.date];
    await markReportsChanged(tx,...dates);
    return {row,removed,added,dates};
  });
  const {row,removed,added,dates} = result;
  return {row, added, revert: () => transact([...stores],'readwrite',async tx => {
    const tasks = tx.objectStore('task'), slots = tx.objectStore('plan_slot');
    if (!same(row,await tasks.get(row.id))) return;
    for (const d of dates) if (d && (await tx.objectStore('diff_report').get(d))?.confirmed_at) return;
    for (const s of removed) if (await slots.get(s.id) || await slots.index('uq').getKey(s.uq_key)) return;
    if (added) {
      const timer = (await tx.objectStore('setting').get('timer_active'))?.value;
      if (!same(added,await slots.get(added.id)) || await tx.objectStore('outcome').get(added.id) ||
        timer && JSON.parse(timer).slot_id === added.id ||
        (await tx.objectStore('log_entry').index('by_task').getAll(row.id)).some(l => l.date === added.date)) return;
      await slots.delete(added.id);
    }
    for (const s of removed) await slots.add(s);
    await tasks.put(before);
    await markReportsChanged(tx,...dates);
  }) };
}

function grouped<T extends {task_id:string|null}>(rows:T[]) {
  const map = new Map<string,T[]>();
  for (const r of rows) if (r.task_id) {
    const group = map.get(r.task_id) ?? [];
    group.push(r);
    map.set(r.task_id,group);
  }
  return map;
}

export const decisions:Record<OutcomeState,string> = {done:'做完了',done_inferred:'已匹配实录',partial:'没做完',missed:'没做',
  excluded:'这次不算',shifted:'已顺延',unknown:'待判定',dropped:'不做了'};

export async function taskIndex(book:string, wall = localISODate()) {
  const [tasks,slots,logs,outcomes,reports,settings,preview,monday] = await Promise.all([
    all('task'),all('plan_slot'),all('log_entry'),all('outcome'),all('diff_report'),transact(['setting'],'readonly',tx=>tx.objectStore('setting').getAll(IDBKeyRange.bound('report_group:','report_group:\uffff'))),previewDay(book),weekStartsOnMonday(),
  ]);
  const states = new Map<string,OutcomeState>();
  const closed = new Set<string>();
  for (const i of preview.items) if (i.plan_slot_id) states.set(i.plan_slot_id,i.outcome);
  for (const o of outcomes) states.set(o.plan_slot_id,o.state);
  for (const report of reports) if (report.confirmed_at) {
    closed.add(report.date);
    if (!report.needs_recompute) for (const i of reportItems(report).items) if (i.plan_slot_id) states.set(i.plan_slot_id,i.outcome);
  }
  const confirmed = new Set(outcomes.filter(o=>o.decided_by==='user' && o.state==='done').map(o=>o.plan_slot_id));
  const decided = new Set([...outcomes.map(o=>o.plan_slot_id),...preview.items.filter(i=>i.log_ids.length).map(i=>i.plan_slot_id)]);
  const byTask = grouped(slots), actual = grouped(logs);
  const groups = new Map(settings.map(s => [s.key,s.value]));
  const names = new Map(tasks.map(t => [t.id,t.title]));
  const parents = new Set(tasks.map(t => t.parent_id));
  return tasks.filter(t => !t.routine_id).map(t => {
    const plans = (byTask.get(t.id) ?? []).sort((a,b) => a.date.localeCompare(b.date) || a.created_at.localeCompare(b.created_at));
    const records = actual.get(t.id) ?? [];
    const logged = new Set(records.map(l => l.date));
    const removable = plans.filter(s => s.date >= book && !s.shifted_to_date && !s.routine_id && !logged.has(s.date) && !closed.has(s.date) && !decided.has(s.id));
    const endedOn = t.deadline_completed_ledger ?? t.deadline_completed_on ?? t.finished_book;
    const timeline = plans.map(s => ({s,state:endedOn && s.date > endedOn && !states.has(s.id) ? 'excluded' as const : s.shifted_to_date && !s.shifted_after_close && !decided.has(s.id) ? 'shifted' as const : states.get(s.id) ?? 'unknown'}));
    const finished = timeline.filter(p => (p.state==='done' || p.state==='done_inferred') &&
      (closed.has(p.s.date) || confirmed.has(p.s.id))).map(p=>p.s.date);
    const next = isEnded(t) ? undefined : timeline.find(p => p.s.date >= book && !p.s.shifted_to_date && p.state === 'unknown' && !closed.has(p.s.date))?.s;
    const last = timeline.at(-1);
    const goal = !!(t.deadline_tracked || t.target || t.cycle || parents.has(t.id));
    const activeUnknown = timeline.some(p=>!p.s.shifted_to_date && !closed.has(p.s.date) && p.state==='unknown' && !logged.has(p.s.date));
    const done = t.state!=='dropped' && (isEnded(t) || !goal && !t.hold && !next && !activeUnknown && !!last && ['done','done_inferred'].includes(last.state));
    const archived = t.state==='dropped' || done || !goal && !t.hold && !next && (t.state === 'someday' || last?.state === 'excluded' || !last && !!records.length);
    const follow = !archived && !!t.hold?.follow && t.hold.follow <= wall;
    const urgent = !archived && !!t.due_date && (t.due_date <= addDays(wall,3) || !!t.alerts?.some(n=>addDays(t.due_date!,-n)===wall));
    const cycle = t.cycle && cycleStatus(t.cycle,finished,wall,monday);
    const group = groups.get('report_group:'+normalize(t.title));
    const parent = t.parent_id && names.get(t.parent_id);
    const status = archived ? t.state === 'dropped' ? '已放弃' : done ? '已完成' : '已归档' :
      t.hold ? holdLabels[t.hold.kind] : next ? next.date === book ? '已排入本日' : '未来安排' : goal ? '进行中' : '待安排';
    const recent = [last?.s.date, ...logged, t.progress?.at(-1)?.date,t.updated_at.slice(0,10)].filter(Boolean).sort().at(-1)!;
    const stale = !archived && !t.hold?.follow && !next && recent <= addDays(wall,-30);
    return {t,group,parent,status,archived,goal,next,done,follow,urgent,cycle,stale,recent,removable,timeline,records,
      minutes:records.reduce((sum,l) => sum+l.minutes,0), rank:follow ? 0 : urgent ? 1 : cycle?.due && !t.hold && !next ? 2 : 3};
  }).sort((a,b) => a.rank-b.rank || b.recent.localeCompare(a.recent));
}
export type FileRow = Awaited<ReturnType<typeof taskIndex>>[number];
