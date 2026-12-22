import { mustAlarmId, type MustAlarm, type MustSnooze } from './mustNotify';

export type Scheduled = MustSnooze & { id: number };
type Wanted = MustAlarm & { id: number; signature: string; revisions: Record<string, string> };
type SystemNotice = { id: number; title?: string; body?: string; extra?: { signature?: string } };

function alarmRevisionKey(date: string, id: string, revisions?: Record<string, string>): string {
  return JSON.stringify([date, id, revisions?.[id] ?? '']);
}

/** 保留原有 ID 与签名格式，升级时可继续识别已排期的提醒。 */
export function indexAlarms(alarms: MustAlarm[], revisionBySlot: ReadonlyMap<string, string | null | undefined>, exact: boolean) {
  const wanted = new Map<number, Wanted>();
  for (const alarm of alarms) {
    const revisions = Object.fromEntries(alarm.ids.flatMap(id => {
      const revision = revisionBySlot.get(id);
      return revision ? [[id, revision] as const] : [];
    }));
    const key = Object.keys(revisions).length ? alarm.key + ':' + JSON.stringify(revisions) : alarm.key;
    let id = mustAlarmId(key);
    while (wanted.has(id)) id = mustAlarmId(key + ':' + id);
    const signature = JSON.stringify([key, alarm.at, alarm.ids, exact]);
    wanted.set(id, { ...alarm, id, signature, revisions });
  }
  return wanted;
}

/** 已送达的通知可能没有 extra，此时仍按标题与正文匹配。 */
export function planNotifications(wanted: ReadonlyMap<number, Wanted>, pending: SystemNotice[],
  delivered: SystemNotice[], sent: Scheduled[], now: number) {
  const sentKeys = new Set(sent.flatMap(row => row.ids.map(id => alarmRevisionKey(row.date, id, row.revisions))));
  const current = (row: SystemNotice) => {
    const entry = wanted.get(row.id);
    return !!entry && entry.title === row.title && entry.body === row.body && (!row.extra || entry.signature === row.extra.signature);
  };
  const cancel = new Set<number>();
  const keep = new Set<number>();
  const visible = new Set<number>();
  for (const row of pending) (current(row) ? keep : cancel).add(row.id);
  for (const row of delivered) (current(row) ? visible : cancel).add(row.id);
  for (const id of cancel) keep.delete(id);

  const add = [...wanted.values()].filter(alarm => {
    if (alarm.at <= now || visible.has(alarm.id) || keep.has(alarm.id)) return false;
    // 用户主动延后可再次提醒，普通排期按账本日、事项和提醒版本去重。
    return alarm.key.startsWith('later:') ||
      alarm.ids.some(id => !sentKeys.has(alarmRevisionKey(alarm.date, id, alarm.revisions)));
  });
  return { cancel, keep, add };
}
