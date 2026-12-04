import { addDays, dayKeyFor, isValidDate, PLAN_AHEAD_DAYS } from '../core/date';
import { isAndroid, loadNotifications, nativeCheck } from '../core/native';
import { isMustAlarmId, MUST_NOTIFY_SETTING, mustAlarmId, mustAlarms, SNOOZE_MINUTES, type MustAlarm, type MustSnooze } from '../core/mustNotify';
import { all, byIndex, get, getDb, settingGet } from '../db/db';
import { previewDay } from '../db/diff';
import { toast } from './toast';

const SNOOZES = 'daydiff.must-snoozes';
const ACTION_GROUP = 'daydiff-must-actions';
const ACTION_SNOOZE = 'snooze-30';
const SCHEDULED = 'daydiff.must-scheduled';

type Scheduled = MustSnooze & { id: number };
type Wanted = MustAlarm & { id: number; signature: string; revisions: Record<string, string> };
type NextReminder = { enabled: boolean; bySlot: Map<string, number> };

function alarmRevisionKey(date: string, id: string, revisions?: Record<string, string>): string {
  return JSON.stringify([date, id, revisions?.[id] ?? '']);
}

function snoozesFor(book: string): MustSnooze[] {
  try {
    const rows = JSON.parse(localStorage.getItem(SNOOZES) ?? '[]') as MustSnooze[];
    return rows.filter(row => row.date >= book && Array.isArray(row.ids) && Number.isFinite(row.at));
  } catch { return []; }
}

function scheduledAlarms(): Scheduled[] {
  try {
    const rows = JSON.parse(localStorage.getItem(SCHEDULED) ?? '[]') as Scheduled[];
    return rows.filter(row => isMustAlarmId(row.id) && Array.isArray(row.ids) && Number.isFinite(row.at));
  } catch { return []; }
}

async function sync(): Promise<NextReminder> {
  const notifications = await loadNotifications();
  const now = new Date();
  const enabled = (await settingGet(MUST_NOTIFY_SETTING)) === '1' && await nativeCheck() === 'granted';
  const [pending, delivered] = await Promise.all([notifications.getPending(), notifications.getDeliveredNotifications()]);
  const ours = pending.notifications.filter(row => isMustAlarmId(row.id));
  const visible = delivered.notifications.filter(row => isMustAlarmId(row.id));
  const saved = scheduledAlarms();
  const bySlot = new Map<string, number>();
  if (!enabled) {
    const ids = [...new Set([...ours, ...visible].map(row => row.id))];
    if (ids.length) await notifications.cancel({ notifications: ids.map(id => ({ id })) });
    if (saved.length) localStorage.setItem(SCHEDULED, JSON.stringify(saved.filter(row => row.at <= now.getTime() && !ours.some(pending => pending.id === row.id))));
    return { enabled, bySlot };
  }
  const cut = Number(await settingGet('day_cut_hour') ?? '4');
  const book = dayKeyFor(now, cut);
  const window = IDBKeyRange.bound(book, addDays(book, PLAN_AHEAD_DAYS));
  const [slots, tasks, reports] = await Promise.all([
    byIndex('plan_slot', 'by_date', window), all('task'),
    (await getDb()).getAll('diff_report', window),
  ]);
  const taskById = new Map(tasks.map(task => [task.id, task]));
  const closed = new Set(reports.filter(report => report.confirmed_at).map(report => report.date));
  const forwarded = new Set(slots.flatMap(slot => slot.shifted_from_id ? [slot.shifted_from_id] : []));
  const candidates = slots.filter(slot => slot.priority === 'must' && !slot.shifted_to_date && !closed.has(slot.date) && !forwarded.has(slot.id));
  const reviewed = candidates.some(slot => slot.date === book) ? await previewDay(book) : null;
  const resolved = new Set(reviewed?.items.filter(row =>
    ['done', 'overrun', 'early', 'excluded', 'dropped'].includes(row.bucket)).map(row => row.plan_slot_id));
  const plans = candidates.flatMap(slot => {
    const task = slot.task_id ? taskById.get(slot.task_id) : undefined;
    return resolved.has(slot.id) || task?.deadline_completed_on || task?.state === 'done' || task?.state === 'dropped'
      ? [] : [{ slot, title: task?.title ?? '打开今日计划查看' }];
  });
  const revisionBySlot = new Map(plans.map(({ slot }) => [slot.id, slot.reminder_revision]));
  const wanted = new Map<number, Wanted>();
  for (const alarm of mustAlarms(plans, cut, snoozesFor(book))) {
    const revisions = Object.fromEntries(alarm.ids.flatMap(id => {
      const revision = revisionBySlot.get(id);
      return revision ? [[id, revision] as const] : [];
    }));
    const key = Object.keys(revisions).length ? alarm.key + ':' + JSON.stringify(revisions) : alarm.key;
    let id = mustAlarmId(key);
    while (wanted.has(id)) id = mustAlarmId(key + ':' + id);
    const signature = JSON.stringify([key, alarm.at, alarm.ids]);
    wanted.set(id, { ...alarm, id, signature, revisions });
  }
  const old = new Map(ours.map(row => [row.id, row]));
  const sent = saved.filter(row => row.date >= book && row.at <= now.getTime() && !old.has(row.id));
  const sentKeys = new Set(sent.flatMap(row => row.ids.map(id => alarmRevisionKey(row.date, id, row.revisions))));
  const current = (row: { id: number; title?: string; body?: string; extra?: { signature?: string } }) => {
    const entry = wanted.get(row.id);
    return !!entry && entry.title === row.title && entry.body === row.body && (!row.extra || entry.signature === row.extra.signature);
  };
  const cancel = [...new Set([...ours, ...visible].filter(row => !current(row)).map(row => row.id))];
  if (cancel.length) await notifications.cancel({ notifications: cancel.map(id => ({ id })) });
  const add = [...wanted.values()].filter(alarm => alarm.at > now.getTime() && !visible.some(row => row.id === alarm.id && current(row))
    && (!old.has(alarm.id) || cancel.includes(alarm.id)) &&
    (alarm.key.startsWith('later:') || alarm.ids.some(id => !sentKeys.has(alarmRevisionKey(alarm.date, id, alarm.revisions)))));
  const scheduled = add.length ? await notifications.schedule({ notifications: add.map(alarm => ({
    id: alarm.id, title: alarm.title, body: alarm.body, actionTypeId: ACTION_GROUP,
    schedule: { at: new Date(alarm.at), allowWhileIdle: true },
    extra: { date: alarm.date, ids: alarm.ids, signature: alarm.signature, revisions: alarm.revisions },
  })) }) : null;
  const added = new Set(scheduled?.notifications.map(row => row.id));
  const pendingNow = [...wanted.values()].filter(row => added.has(row.id) || (old.has(row.id) && !cancel.includes(row.id)));
  for (const alarm of pendingNow) {
    if (alarm.at > now.getTime()) for (const id of alarm.ids) bySlot.set(id, alarm.at);
  }
  const next = [...sent, ...pendingNow.map(({ id, date, ids, at, revisions }) => ({ id, date, ids, at, revisions }))];
  localStorage.setItem(SCHEDULED, JSON.stringify(next));
  return { enabled, bySlot };
}

let serial: Promise<NextReminder> = Promise.resolve({ enabled: false, bySlot: new Map() });
export function syncMustNotifications(): Promise<NextReminder> {
  if (!isAndroid()) return Promise.resolve({ enabled: false, bySlot: new Map() });
  serial = serial.catch(() => undefined).then(sync);
  return serial;
}

export async function listenMustNotifications() {
  const plugin = await loadNotifications();
  await plugin.registerActionTypes({ types: [{ id: ACTION_GROUP, actions: [{ id: ACTION_SNOOZE, title: '30 分钟后提醒' }] }] });
  return plugin.addListener('localNotificationActionPerformed', async event => {
    if (!isMustAlarmId(event.notification.id)) return;
    const { date, ids, revisions } = event.notification.extra ?? {};
    if (typeof date !== 'string' || !isValidDate(date) || !Array.isArray(ids) ||
      !ids.length || !ids.every(id => typeof id === 'string')) return;
    if (event.actionId === ACTION_SNOOZE) {
      try {
        const now = new Date();
        const cut = Number(await settingGet('day_cut_hour') ?? '4');
        const at = now.getTime() + SNOOZE_MINUTES * 60_000;
        const book = dayKeyFor(now, cut);
        if (date < book || dayKeyFor(new Date(at), cut) > date || (await get('diff_report', date))?.confirmed_at) {
          toast('这本账已结束，无法再提醒');
          return;
        }
        const slots = await Promise.all(ids.map(id => get('plan_slot', id)));
        const matching = slots.flatMap(slot => slot?.date === date && slot.priority === 'must' &&
          slot.reminder_revision === revisions?.[slot.id] ? [slot.id] : []);
        if (!matching.length) {
          toast('这条提醒的设置已更新');
          return;
        }
        const next = snoozesFor(book).map(row => ({ ...row, ids: row.ids.filter(id => !matching.includes(id)) }))
          .filter(row => row.ids.length);
        localStorage.setItem(SNOOZES, JSON.stringify([...next, { date, ids: matching, at, revisions }]));
        await plugin.cancel({ notifications: [{ id: event.notification.id }] });
        const { bySlot } = await syncMustNotifications();
        toast(matching.some(id => bySlot.get(id) === at) ? '已延后 30 分钟' : '这条提醒当前无需延后');
      } catch {
        toast('没能延后这条提醒');
      }
      return;
    }
    window.location.hash = '#/today?' + new URLSearchParams({ d: date, ...(ids.length === 1 ? { plan: ids[0] } : { focus: '1' }) }).toString();
  });
}
