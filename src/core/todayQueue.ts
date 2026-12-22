import type { Bucket, DiffItem, PlanSlotRow } from '../types';
import { diffDays, offsetOfMinute, parseHM } from './date';
import { executionGroup, needsPlanCheck, priorityRank } from './plan';

export interface QueueItem {
  slot: Pick<PlanSlotRow, 'id' | 'priority' | 'minutes' | 'start_time'>;
  item?: Pick<DiffItem, 'bucket' | 'evidence'>;
  title: string;
  due: string | null;
  age: number;
  misses: number;
  shifts: number;
}
export const labels = { all: '待办', must: '必须做', due:'临期', important: '重要', normal: '普通', missed: '反复未做', old: '搁置' };
export type Filter = keyof typeof labels;

export function pending(item?: QueueItem['item']) {
  return !item || item.bucket === 'partial' || needsPlanCheck(item);
}

export function matches(row: QueueItem, filter: Filter, wall='') {
  if (filter === 'due') return !!row.due && row.due<=wall;
  if (filter === 'all') return true;
  if (filter === 'missed') return row.misses >= 2;
  if (filter === 'old') return row.age >= 3;
  return (row.slot.priority ?? 'normal') === filter;
}

// 只沿同一排期的顺延链回溯，重新安排同名事项不承接旧日期。
export function waitingDays(current: PlanSlotRow, history: readonly PlanSlotRow[], progress: readonly string[]) {
  const sources = new Map(history.map(s => [s.id, s]));
  let first = current;
  while (first.shifted_from_id) {
    const parent = sources.get(first.shifted_from_id);
    if (!parent || parent.task_id !== current.task_id || parent.date >= first.date) break;
    first = parent;
  }
  const since = progress.reduce((d, p) => p <= current.date && p > d ? p : d, first.date);
  return diffDays(since, current.date);
}

type Options = {
  date: string; wall: string; now: number; cut: number; free: number;
  pins: string[]; order: string[]; batch: number; active?: string;
};

export function arrange<T extends QueueItem>(rows: readonly T[], options: Options) {
  const { date, wall, now, cut, free, pins, order, batch, active } = options;
  const until = (r: T) => r.slot.start_time ? offsetOfMinute(parseHM(r.slot.start_time), cut) - offsetOfMinute(now, cut) : Infinity;
  const soon = (r: T) => until(r) >= 0 && until(r) <= 30;
  const urgent = (r: T) => !!r.due && r.due <= wall || soon(r);
  const protectedRow = (r: T) => urgent(r) || r.slot.priority === 'must';
  const rank = (r: T) => urgent(r) ? 0 : r.slot.priority === 'must' ? 1 : r.misses >= 2 ? 2 :
    r.slot.priority === 'important' || r.item?.bucket === 'partial' ? 3 : r.age >= 7 ? 4 : 5;
  const manual = (r: T) => {
    const index = order.indexOf(r.slot.id);
    return index < 0 ? Infinity : index;
  };
  const compare = (a: T, b: T) => rank(a) - rank(b) || priorityRank(a.slot) - priorityRank(b.slot)
    || manual(a) - manual(b) || b.misses - a.misses || (b.age >= 5 ? b.age : 0) - (a.age >= 5 ? a.age : 0)
    || b.shifts - a.shifts || until(a) - until(b);
  const sorted = rows.filter(r => pending(r.item)).sort(compare);
  const pinned = pins.flatMap(id => sorted.filter(r => r.slot.id === id && id !== active)).slice(0, 3);
  const eligible = sorted.filter(r => !pinned.includes(r) && r.slot.id !== active && (!r.slot.start_time || soon(r)));
  const top = [...pinned, ...eligible.filter(protectedRow)].slice(0, 3);
  const pool = eligible.filter(r => !protectedRow(r));
  // 前两位优先解决高优事项，第三位给久未处理或适合当前空档的事。
  const fixed = pool.filter(r => rank(r) <= 3).slice(0, Math.max(0, 2 - top.length));
  const rotating = pool.filter(r => !fixed.includes(r));
  const fit = (r: T) => !!r.slot.minutes && r.slot.minutes <= free;
  rotating.sort((a,b) => Number(b.age >= 7) - Number(a.age >= 7) || Number(fit(b)) - Number(fit(a)) || compare(a,b));
  const room = 3 - top.length - fixed.length;
  const first = rotating[0];
  // 条件相同的候选按账本日轮换，保留同级提前和紧急事项的优先权。
  const peers = first ? rotating.filter(r => (r.age >= 7) === (first.age >= 7) && fit(r) === fit(first)
    && rank(r) === rank(first) && manual(r) === manual(first) && r.shifts === first.shifts) : [];
  const daily = peers.length > room ? diffDays('2000-01-01', date) % peers.length : 0;
  if (daily) {
    const other = rotating.filter(r => !peers.includes(r));
    rotating.splice(0, rotating.length, ...peers.slice(daily), ...peers.slice(0, daily), ...other);
  }
  const start = rotating.length ? batch * room % rotating.length : 0;
  const picks = [...top, ...fixed, ...rotating.slice(start), ...rotating.slice(0, start)].slice(0, 3);
  const rest = sorted.filter(r => !picks.includes(r));
  const visible = rest.filter((r, i) => i < 5 || protectedRow(r) || r.slot.id === active);
  return { sorted, picks, rest, visible, canRotate: room > 0 && rotating.length > room };
}

export function closedGroup(bucket?: Bucket) {
  return executionGroup(bucket) === 2 ? 'done' : 'decided';
}

/** 只撤回本项的顺序变化，保留其后其他事项的调整。 */
export function restorePosition(current: string[], before: string[], id: string) {
  const rest = current.filter(v => v !== id);
  const old = before.indexOf(id);
  if (old < 0) return rest;
  const following = before.slice(old + 1).find(v => rest.includes(v));
  rest.splice(following ? rest.indexOf(following) : rest.length, 0, id);
  return rest;
}
