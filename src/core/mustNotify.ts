import { addDays, parseHM } from './date';
import type { PlanSlotRow } from '../types';

export const MUST_NOTIFY_SETTING = 'must_notify_enabled';
export const SNOOZE_MINUTES = 30;
const MINUTE = 60_000;
const ALARM_NS = 1_000_000;
const ALARM_SPAN = 2_000_000_000;

export interface MustPlan {
  slot: PlanSlotRow;
  title: string;
}

export interface MustAlarm {
  key: string;
  date: string;
  ids: string[];
  at: number;
  title: string;
  body: string;
}

export interface MustSnooze {
  date: string;
  ids: string[];
  at: number;
  revisions?: Record<string, string>;
}

/** 凌晨的计划时刻在账本日期的次日。 */
function clockAt(date: string, time: string, cut: number): number {
  const minutes = parseHM(time);
  const wall = minutes < cut * 60 ? addDays(date, 1) : date;
  const at = new Date(wall + 'T00:00');
  at.setHours(Math.floor(minutes / 60), minutes % 60);
  return at.getTime();
}

export function mustAlarms(plans: readonly MustPlan[], cut: number, snoozes: readonly MustSnooze[] = []): MustAlarm[] {
  const alarms: MustAlarm[] = [];
  const groups = new Map<string, MustPlan[]>();
  const byId = new Map(plans.map(plan => [plan.slot.id, plan]));
  const muted = new Set<string>();
  function group(key: string, date: string, rows: MustPlan[], at: number) {
    alarms.push({
      key, date, ids: rows.map(row => row.slot.id).sort(), at,
      title: '还有 ' + rows.length + ' 件必须做',
      body: rows.slice(0, 3).map(row => row.title).join('、') + (rows.length > 3 ? ' 等' : ''),
    });
  }
  for (const snooze of snoozes) {
    const rows = snooze.ids.flatMap(id => {
      const row = byId.get(id);
      return row?.slot.date === snooze.date && row.slot.reminder_revision === snooze.revisions?.[id] ? [row] : [];
    });
    if (!rows.length) continue;
    for (const row of rows) muted.add(row.slot.id);
    group('later:' + snooze.date + ':' + rows.map(row => row.slot.id).sort().join(','), snooze.date, rows, snooze.at);
  }
  for (const row of plans) {
    const { slot, title } = row;
    if (muted.has(slot.id)) continue;
    if (slot.remind_at || slot.start_time) {
      const at = slot.remind_at ? clockAt(slot.date, slot.remind_at, cut) : clockAt(slot.date, slot.start_time!, cut) - 15 * MINUTE;
      alarms.push({ key: 'plan:' + slot.id, date: slot.date, ids: [slot.id], at, title: '必须做 · ' + title,
        body: slot.start_time ? slot.start_time + ' 开始' : '打开查看这件事' });
    } else {
      const rows = groups.get(slot.date) ?? [];
      rows.push(row);
      groups.set(slot.date, rows);
    }
  }
  for (const [date, rows] of groups) group('daily:' + date, date, rows, clockAt(date, '16:30', cut));
  return alarms;
}

export const isMustAlarmId = (id: number): boolean => id >= ALARM_NS && id < ALARM_NS + ALARM_SPAN;

export function mustAlarmId(key: string): number {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
  return ALARM_NS + (hash >>> 0) % ALARM_SPAN;
}
