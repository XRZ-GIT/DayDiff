import type { DiffItem, TaskRow } from '../types';
import { isPlanDone } from './plan';

// 只看本账本日。完成整个目标时，已经做成的关联排期不再额外长一次。
export function growthStage(date: string, items: readonly Pick<DiffItem, 'bucket' | 'task_id' | 'outcome'>[],
  tasks: readonly Pick<TaskRow, 'id' | 'deadline_completed_on' | 'deadline_completed_ledger'>[]) {
  const goals = new Set(tasks.filter(t => (t.deadline_completed_ledger ?? t.deadline_completed_on) === date).map(t => t.id));
  let count = 0;
  for (const item of items) {
    if (!isPlanDone(item.bucket) || item.outcome === 'done_inferred') continue;
    count++;
    if (item.task_id) goals.delete(item.task_id);
  }
  count += goals.size;
  return count >= 5 ? 3 : count >= 3 ? 2 : count ? 1 : 0;
}

// 收账小结覆盖全部计划（含生活类），保留完成度原有的统计口径。
export function closingLine(items: readonly Pick<DiffItem, 'bucket' | 'outcome'>[]) {
  const done = items.filter(i => isPlanDone(i.bucket) && i.outcome !== 'done_inferred').length;
  const partial = items.filter(i => i.bucket === 'partial').length;
  const shifted = items.filter(i => i.bucket === 'shifted').length;
  return [done && '做成 ' + done + ' 件', partial && '推进 ' + partial + ' 件',
    shifted && '顺延 ' + shifted + ' 件'].filter(Boolean).join(' · ');
}
