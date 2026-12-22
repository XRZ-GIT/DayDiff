import { addDays, diffDays, isValidDate } from '../core/date';
import { priorityRank } from '../core/plan';
import type { PlanSlotRow, TaskRow } from '../types';
import { markReportsChanged, transact } from './db';
import { loopSnapshot } from './diff';
import { draftPlanSlot } from './task';

export interface OldTask {
  task: TaskRow;
  latest: string;
  source: PlanSlotRow;
  partial: boolean;
  archived: boolean;
}

export async function recoveryQueue(book: string) {
  const { recovery: state, loops, active, slots, tasks, reports, logs, outcomes } = await loopSnapshot(book);
  const through = state?.through ?? '';
  const gap = state?.book === book ? diffDays(state.previous, book) : 0;
  const byTask = new Map(tasks.map(t => [t.id, t]));
  const bySlot = new Map(slots.map(s => [s.id, s]));
  const groups = new Map<string, OldTask>();
  for (const loop of loops) {
    const task = loop.task_id && byTask.get(loop.task_id);
    const slot = loop.slot_id && bySlot.get(loop.slot_id);
    if (!task || task.hold || !slot || task.deadline_tracked || task.routine_id || slot.routine_id) continue;
    const previous = groups.get(task.id);
    const latest = previous && previous.latest > slot.date ? previous.latest : slot.date;
    groups.set(task.id, { task, latest, archived: latest <= through,
      source: previous && priorityRank(previous.source) <= priorityRank(slot) ? previous.source : slot,
      partial: !!previous?.partial || loop.status === 'partial' });
  }
  const items = [...groups.values()].sort((a, b) => priorityRank(a.source) - priorityRank(b.source)
    || Number(b.partial) - Number(a.partial) || b.task.shift_count - a.task.shift_count || b.latest.localeCompare(a.latest));
  const yesterday = addDays(book, -1);
  const settled = new Set(reports.filter(r => r.confirmed_at).map(r => r.date));
  const recentStart = addDays(book, -3);
  const pendingDates = [...new Set([...slots.filter(s => s.source !== 'routine' && !s.shifted_to_date &&
    (!s.task_id || !['done', 'dropped'].includes(byTask.get(s.task_id)?.state ?? '') && !byTask.get(s.task_id)?.deadline_completed_on)),
    ...logs, ...outcomes.filter(o => o.decided_by === 'user')].map(row => row.date)
    .filter(date => date > through && date < book && !settled.has(date) && date >= recentStart))].sort().reverse();
  const recent = items.filter(item => item.latest >= (state?.previous ?? book));
  const grouped = new Set(gap >= 2 ? recent.map(row => row.task.id) : []);
  const outstanding = active.filter(row => !grouped.has(row.task_id ?? '')).slice(0, 20);
  const undated = tasks.filter(t => t.state === 'done' && t.recovered_done_on === null);
  return { items, gap, yesterday, pendingDates, dismissed: state?.dismissed, through, recent, outstanding, undated };
}

type Decision = 'done' | 'drop' | 'plan';
export async function resolveOldTask(item: OldTask, book: string, action: Decision, completed: string | null = null) {
  if (completed !== null && (!isValidDate(completed) || completed > book)) throw new Error('完成日期无效');
  const stores = ['task', 'plan_slot', 'diff_report', 'outcome', 'log_entry'] as const;
  const result = await transact([...stores], 'readwrite', async tx => {
    const tasks = tx.objectStore('task'), slots = tx.objectStore('plan_slot');
    const before = await tasks.get(item.task.id);
    const source = await slots.get(item.source.id);
    const reports = tx.objectStore('diff_report');
    if (!before || before.updated_at !== item.task.updated_at || before.deadline_tracked || before.routine_id ||
      !source || source.task_id !== before.id || source.shifted_to_date || source.date >= book ||
      ['done', 'dropped'].includes(before.state) ||
      (await slots.index('by_task').getAll(before.id)).some(s => s.date >= book)) return;
    const stamp = new Date().toISOString();
    const target = (await reports.get(book))?.confirmed_at ? addDays(book, 1) : book;
    const plan = action === 'plan' ? draftPlanSlot(before, target, { priority: source.priority, minutes: source.minutes }, stamp) : null;
    if (plan) {
      if ((await reports.get(target))?.confirmed_at) return;
      await slots.add(plan);
      await markReportsChanged(tx, target);
    }
    const row: TaskRow = { ...before, updated_at: stamp, recovered_through: addDays(book, -1),
      state: plan ? 'ready' : action === 'done' ? 'done' : 'dropped',
      ...(action === 'done' ? { recovered_done_on: completed } : {}) };
    await tasks.put(row);
    return { before, row, plan };
  });
  if (!result) return null;
  const { before, row, plan } = result;
  return { date: plan?.date, revert: () => transact([...stores], 'readwrite', async tx => {
    const tasks = tx.objectStore('task'), slots = tx.objectStore('plan_slot');
    if (JSON.stringify(await tasks.get(row.id)) !== JSON.stringify(row)) return;
    if (plan) {
      if (JSON.stringify(await slots.get(plan.id)) !== JSON.stringify(plan) ||
        (await tx.objectStore('diff_report').get(plan.date))?.confirmed_at || await tx.objectStore('outcome').get(plan.id) ||
        (await tx.objectStore('log_entry').index('by_task').getAll(row.id)).some(log => log.date === plan.date)) return;
      await slots.delete(plan.id);
      await markReportsChanged(tx, plan.date);
    }
    await tasks.put(before);
  }) };
}
