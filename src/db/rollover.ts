import type { IDBPTransaction } from 'idb';
import { priorityRank } from '../core/plan';
import type { DiffItem } from '../types';
import { asSlot, markReportsChanged, transact, type DayDiffDB, type SlotRow, type StoreName } from './db';

interface Rollover {
  sources: SlotRow[];
  target: SlotRow;
}

const eligible = (item: DiffItem) => !item.shifted_to && (item.bucket === 'missed' || item.bucket === 'partial');

async function runningSlot(tx: IDBPTransaction<DayDiffDB, StoreName[], 'readwrite'>) {
  const raw = (await tx.objectStore('setting').get('timer_active'))?.value;
  if (!raw) return null;
  try { return JSON.parse(raw)?.slot_id; }
  catch { return null; }
}

export async function removeResolvedRollovers(tx: IDBPTransaction<DayDiffDB, StoreName[], 'readwrite'>,
  date: string, to: string, items: DiffItem[]): Promise<Set<string>> {
  const removed = new Set<string>();
  if ((await tx.objectStore('diff_report').get(to))?.confirmed_at) return removed;
  const running = await runningSlot(tx);
  const slots = tx.objectStore('plan_slot');
  const [sources, targets] = await Promise.all([slots.index('by_date').getAll(date), slots.index('by_date').getAll(to)]);
  const byId = new Map(items.map(item => [item.plan_slot_id, item.bucket]));
  for (const target of targets) {
    if (target.id === running) continue;
    const origin = sources.find(slot => slot.id === target.shifted_from_id && slot.shifted_after_close && slot.shifted_to_date === to);
    if (!origin || !target.task_id || target.shifted_to_date || target.updated_at !== target.created_at ||
      target.planned_mode !== 'list' || target.start_time || target.end_time || target.minutes !== origin.minutes ||
      target.priority !== origin.priority || target.remind_at !== origin.remind_at ||
      target.reminder_revision !== origin.reminder_revision) continue;
    const group = sources.filter(slot => slot.task_id === target.task_id && slot.shifted_after_close && slot.shifted_to_date === to);
    if (group.some(slot => !byId.has(slot.id) || byId.get(slot.id) === 'missed' || byId.get(slot.id) === 'partial')) continue;
    const others = await slots.index('by_task').getAll(target.task_id);
    if (others.some(slot => slot.shifted_from_id === target.id) || await tx.objectStore('outcome').get(target.id)) continue;
    const logs = await tx.objectStore('log_entry').index('by_task').getAll(target.task_id);
    if (logs.some(log => log.date === to)) continue;
    await slots.delete(target.id);
    for (const slot of group) {
      const { shifted_to_date, shifted_after_close, ...rest } = slot;
      await slots.put(rest);
      removed.add(slot.id);
    }
    const tasks = tx.objectStore('task');
    const task = await tasks.get(target.task_id);
    if (task) await tasks.put({ ...task, shift_count: Math.max(0, task.shift_count - 1) });
  }
  if (removed.size) await markReportsChanged(tx, to);
  return removed;
}

export async function writeRollover(tx: IDBPTransaction<DayDiffDB, StoreName[], 'readwrite'>,
  sourceDate: string, toDate: string, items: DiffItem[], now: string): Promise<Rollover[]> {
  if (!items.some(eligible) || (await tx.objectStore('diff_report').get(toDate))?.confirmed_at) return [];
  const slots = tx.objectStore('plan_slot');
  const [sourceSlots, later] = await Promise.all([
    slots.index('by_date').getAll(sourceDate),
    slots.index('by_date').getAll(IDBKeyRange.lowerBound(sourceDate, true)),
  ]);
  const forwarded = new Set(later.map(slot => slot.shifted_from_id));
  const alreadyPlanned = new Set(later.filter(slot => slot.date === toDate && !slot.shifted_to_date && !forwarded.has(slot.id))
    .map(slot => slot.task_id));
  const unfinished = new Set(items.filter(eligible).map(item => item.plan_slot_id));
  const groups = new Map<string, SlotRow[]>();
  for (const slot of sourceSlots) {
    if (slot.source === 'routine' || !slot.task_id || !unfinished.has(slot.id) ||
      slot.shifted_to_date || forwarded.has(slot.id) || alreadyPlanned.has(slot.task_id)) continue;
    const group = groups.get(slot.task_id) ?? [];
    group.push(slot);
    groups.set(slot.task_id, group);
  }
  const tasks = tx.objectStore('task');
  const moves: Rollover[] = [];
  for (const [taskId, sources] of groups) {
    const task = await tasks.get(taskId);
    if (!task || task.hold || sourceDate <= (task.recovered_through ?? '') || task.deadline_completed_on || ['done', 'dropped', 'someday'].includes(task.state)) continue;
    const source = [...sources].sort((a, b) => priorityRank(a) - priorityRank(b))[0];
    const target = asSlot({ ...source,
      id: 'p_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      date: toDate, shifted_from_id: source.id,
      planned_mode: 'list', start_time: null, end_time: null, due_hint: null,
      created_at: now, updated_at: now,
    });
    if (await slots.index('uq').getKey(target.uq_key) != null || await slots.getKey(target.id) != null) continue;
    await slots.add(target);
    for (const slot of sources) await slots.put({ ...slot, shifted_to_date: toDate, shifted_after_close: true });
    await tasks.put({ ...task, shift_count: task.shift_count + 1, updated_at: now });
    moves.push({ sources, target });
  }
  if (moves.length) await markReportsChanged(tx, toDate);
  return moves;
}

/** 已被编辑、有实录或已结账的目标格由用户继续处理。 */
export async function undoRollover(sourceDate: string, moves: Rollover[]): Promise<boolean> {
  return transact(['plan_slot', 'task', 'diff_report', 'outcome', 'log_entry', 'setting'], 'readwrite', async tx => {
    const running = await runningSlot(tx);
    const slots = tx.objectStore('plan_slot');
    const reports = tx.objectStore('diff_report');
    const tasks = tx.objectStore('task');
    let restored = false;
    for (const { sources, target } of moves) {
      if (target.id === running) continue;
      if ((await reports.get(target.date))?.confirmed_at || await tx.objectStore('outcome').get(target.id) ||
        JSON.stringify(await slots.get(target.id)) !== JSON.stringify(target)) continue;
      const logs = await tx.objectStore('log_entry').index('by_task').getAll(target.task_id!);
      if (logs.some(log => log.date === target.date)) continue;
      const currentSources = await Promise.all(sources.map(slot => slots.get(slot.id)));
      if (sources.some((slot, index) => JSON.stringify(currentSources[index]) !== JSON.stringify({
        ...slot, shifted_to_date: target.date, shifted_after_close: true,
      }))) continue;
      await slots.delete(target.id);
      for (const slot of sources) await slots.put(slot);
      const task = await tasks.get(target.task_id!);
      if (task) await tasks.put({ ...task, shift_count: Math.max(0, task.shift_count - 1), updated_at: new Date().toISOString() });
      await markReportsChanged(tx, sourceDate, target.date);
      restored = true;
    }
    return restored;
  });
}
