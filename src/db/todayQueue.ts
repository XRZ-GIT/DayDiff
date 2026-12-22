import type { PlanSlotRow } from '../types';
import { waitingDays } from '../core/todayQueue';
import { byIndex } from './db';

// 只查实际顺延过的事项，避免每次打开今天都扫描整个历史库。
export async function waitingBySlot(slots: readonly PlanSlotRow[]) {
  const result = new Map<string, number>();
  const ids = new Set(slots.flatMap(s => s.shifted_from_id && s.task_id ? [s.task_id] : []));
  await Promise.all([...ids].map(async id => {
    const [plans, logs, outcomes] = await Promise.all([
      byIndex('plan_slot', 'by_task', id), byIndex('log_entry', 'by_task', id), byIndex('outcome', 'by_task', id),
    ]);
    const progress = [...logs.map(l => l.date),
      ...outcomes.filter(o => ['done','partial','done_inferred'].includes(o.state)).map(o => o.date)];
    for (const s of slots) if (s.task_id === id && s.shifted_from_id) result.set(s.id, waitingDays(s, plans, progress));
  }));
  return result;
}
