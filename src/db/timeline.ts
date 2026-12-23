import { dayKeyFor, parseHM, toHM } from '../core/date';
import { pending } from '../core/todayQueue';
import { conflictsWith, duration, minutesInBook, type Busy } from '../core/timeline';
import type { PlanPriority, PlanSlotRow } from '../types';
import { asSlot, markReportsChanged, transact } from './db';
import type { DayBlock, DayView } from './day';

export function timedBlocks(view: DayView) {
  const cut = view.cut_hour;
  const plans: DayBlock[] = [], actual: DayBlock[] = [];
  for (const block of view.blocks) {
    const start = minutesInBook(block.start, cut);
    const row = { ...block, start, end: start + block.end - block.start, overflow: false };
    if (block.log) actual.push(row);
    else plans.push(row);
    for (const log of block.logs ?? []) {
      if (!log.start_time || !log.end_time) continue;
      const min = minutesInBook(parseHM(log.start_time), cut);
      actual.push({ ...row, kind: 'actual', id: log.id, start: min, end: min + log.minutes, minutes: log.minutes,
        slot: undefined, log, logs: undefined, start_time: log.start_time, end_time: log.end_time });
    }
  }
  const busy: Busy[] = [...plans, ...actual];
  for (const {slot, task, item} of view.list_rows) {
    if (!slot.start_time || !pending(item)) continue;
    const start = minutesInBook(parseHM(slot.start_time), cut);
    busy.push({ id: slot.id, title: task?.title ?? item?.title ?? '定时事项', start, end: start, point: true });
  }
  return { plans, actual, busy };
}

/** 只有同一时间的开始点或唯一未定时的排期可以原地补全。 */
export function existingSlot(rows: DayView['list_rows'], taskId: string, start: number | null, timer = false) {
  const open = rows.filter(r => r.slot.task_id === taskId && pending(r.item));
  return (start != null ? open.find(r => r.slot.start_time === toHM(start))?.slot : undefined)
    ?? open.find(r => !r.slot.start_time)?.slot ?? (timer ? open[0]?.slot : undefined);
}

export function scheduleConflict(view: DayView, startTime: string, endTime: string | null, ignore?: string) {
  const minute = parseHM(startTime);
  const start = minutesInBook(minute, view.cut_hour);
  const end = start + (endTime ? duration(minute, parseHM(endTime)) : 1);
  const clashes = timedBlocks(view).busy.filter(b => b.id !== ignore && conflictsWith({start, end}, b));
  if (!clashes.length) return null;
  const first = clashes[0];
  return view.date + ' ' + startTime + (endTime ? '–' + endTime : '') +
    (first.point ? ' 包含「' + first.title + '」的开始时间 ' + toHM(first.start) : ' 与「' + first.title + '」重叠') +
    (clashes.length > 1 ? '，另有 ' + (clashes.length - 1) + ' 处冲突' : '');
}

export interface PlanEdit {
  start: number | null; minutes: number | null; priority: PlanPriority; remind?: string;
  due_date?: string | null;
}
export function slotFields(edit: PlanEdit) {
  const { start, minutes } = edit;
  return { start_time: start == null ? null : toHM(start),
    end_time: start == null || !minutes ? null : toHM(start + minutes),
    minutes, priority: edit.priority, remind_at: edit.remind,
    planned_mode: start == null ? 'list' as const : minutes ? 'timed' as const : 'anchor' as const };
}

export async function retime(slot: PlanSlotRow, edit: PlanEdit) {
  const stores = ['plan_slot', 'diff_report', 'setting', 'task', 'outcome'] as const;
  if (edit.minutes != null && (edit.minutes < 1 || edit.minutes >= 1440)) return null;
  const result = await transact([...stores], 'readwrite', async tx => {
    const plans = tx.objectStore('plan_slot');
    const before = await plans.get(slot.id);
    const settings = tx.objectStore('setting');
    const cut = Number((await settings.get('day_cut_hour'))?.value ?? 4);
    const timer = (await settings.get('timer_active'))?.value;
    const task = before?.task_id ? await tx.objectStore('task').get(before.task_id) : null;
    const outcome = await tx.objectStore('outcome').get(slot.id);
    if (!before || before.updated_at !== slot.updated_at || before.date !== slot.date || before.shifted_to_date ||
      before.routine_id || before.source === 'routine' || before.source === 'calendar' ||
      before.date < dayKeyFor(new Date(), cut) || (await tx.objectStore('diff_report').get(before.date))?.confirmed_at ||
      task?.deadline_completed_on || task?.state === 'dropped' || task?.state === 'done' ||
      outcome?.state === 'done' || timer && JSON.parse(timer).slot_id === slot.id) return null;
    const stamp = new Date().toISOString();
    const next = asSlot({ ...before, ...slotFields(edit), updated_at: stamp, reminder_revision: stamp });
    const duplicate = await plans.index('uq').getKey(next.uq_key);
    if (duplicate && duplicate !== slot.id) return null;
    await plans.put(next);
    const deadline = task && edit.due_date && edit.due_date !== task.due_date
      ? { id: task.id, before: task.due_date, after: edit.due_date } : null;
    if (deadline && task) await tx.objectStore('task').put({ ...task, due_date: deadline.after, updated_at: stamp });
    await markReportsChanged(tx, before.date);
    return { before, next, deadline };
  });
  if (!result) return null;
  return { slot: result.next, revert: () => transact([...stores], 'readwrite', async tx => {
    const plans = tx.objectStore('plan_slot');
    const timer = (await tx.objectStore('setting').get('timer_active'))?.value;
    if (timer && JSON.parse(timer).slot_id === slot.id) return;
    if (JSON.stringify(await plans.get(slot.id)) !== JSON.stringify(result.next) ||
      (await tx.objectStore('diff_report').get(slot.date))?.confirmed_at) return;
    const duplicate = await plans.index('uq').getKey(result.before.uq_key);
    if (duplicate && duplicate !== slot.id) return;
    await plans.put(result.before);
    if (result.deadline) {
      const tasks = tx.objectStore('task');
      const task = await tasks.get(result.deadline.id);
      if (task?.due_date === result.deadline.after) {
        await tasks.put({ ...task, due_date: result.deadline.before, updated_at: new Date().toISOString() });
      }
    }
    await markReportsChanged(tx, slot.date);
  }) };
}
