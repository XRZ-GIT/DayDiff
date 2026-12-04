import type { RoutineContext, RoutineRow } from '../types';

export const ctx: RoutineContext = { anchor_date: '2026-03-02', week_starts_on_monday: 1 };

let seq = 0;

export function routine(over: Partial<RoutineRow> = {}): RoutineRow {
  seq += 1;
  const now = '2026-03-01T00:00:00.000Z';
  return {
    id: over.id ?? `r${seq}`,
    title: '未命名日常',
    category: 'other',
    location: null,
    weekdays: [1],
    week_parity: 'all',
    rrule: null,
    start_time: '09:00',
    end_time: '10:00',
    start_date: null,
    end_date: null,
    cancel_dates: [],
    move_dates: {},
    overrides: {},
    color: null,
    locked: 1,
    preset_id: null,
    source: 'manual',
    external_id: null,
    archived_at: null,
    created_at: now,
    updated_at: now,
    ...over,
  };
}
