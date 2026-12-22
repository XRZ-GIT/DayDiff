import type { Bucket, DiffItem, PlanSlotRow } from '../types';
import { ledgerClockAt, offsetOfMinute, parseHM, spanOf } from './date';

export const PLAN_CHECK_DEFERRED = 'plan_check_deferred:';

const PRIORITY_RANK = { must: 0, important: 1, normal: 2 };

export const priorityRank = (slot: Pick<PlanSlotRow, 'priority'>): number =>
  PRIORITY_RANK[slot.priority ?? 'normal'] ?? PRIORITY_RANK.normal;

export const isPlanDone = (bucket?: Bucket): boolean =>
  bucket === 'done' || bucket === 'overrun' || bucket === 'early';

export function needsPlanCheck(item: Pick<DiffItem, 'bucket' | 'evidence'>): boolean {
  return item.bucket === 'unknown' ||
    (item.bucket === 'missed' && !item.evidence.some(evidence => evidence.signal === 'explicit_confirm'));
}

export function planCheckAt(slot: Pick<PlanSlotRow, 'date' | 'start_time' | 'end_time'>, cut: number): Date | null {
  if (!slot.start_time) return null;
  const due = slot.end_time
    ? spanOf({ start_time: slot.start_time, end_time: slot.end_time }, cut).end
    : offsetOfMinute(parseHM(slot.start_time), cut);
  return ledgerClockAt(slot.date, due, cut);
}

export function settlementChecks(items: readonly DiffItem[], slots: readonly PlanSlotRow[], deferred: ReadonlySet<string>, cut: number, now: Date) {
  const slotById = new Map(slots.map(slot => [slot.id, slot]));
  const eligible: DiffItem[] = [];
  const future = new Set<string>();
  const waiting = new Set<string>();
  for (const item of items) {
    if (!item.plan_slot_id) continue;
    const slot = slotById.get(item.plan_slot_id);
    const at = slot && planCheckAt(slot, cut);
    if (at && at > now && !item.shifted_to && !isPlanDone(item.bucket) &&
      !['excluded', 'dropped'].includes(item.bucket) && !item.evidence.some(e => e.signal === 'explicit_confirm')) {
      future.add(item.plan_slot_id);
    } else if (needsPlanCheck(item)) {
      eligible.push(item);
      if (deferred.has(item.plan_slot_id)) waiting.add(item.plan_slot_id);
    }
  }
  return { eligible, future, waiting };
}

export function executionGroup(bucket?: Bucket): number {
  if (isPlanDone(bucket)) return 2;
  return bucket === 'excluded' || bucket === 'dropped' || bucket === 'shifted' ? 1 : 0;
}
