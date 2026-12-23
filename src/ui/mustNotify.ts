import { indexAlarms, planNotifications, type Scheduled } from '../core/notificationPlan';
import { taskAlarms } from '../core/management';
import { localISODate, addDays, dayKeyFor, isValidDate, PLAN_AHEAD_DAYS } from '../core/date';
import { isAndroid, loadNotifications, nativeCheck } from '../core/native';
import { isMustAlarmId, MUST_NOTIFY_SETTING, mustAlarms, SNOOZE_MINUTES, type MustSnooze } from '../core/mustNotify';
import { all, byIndex, get, getDb, settingGet } from '../db/db';
import { previewDay } from '../db/diff';
import { toast } from './toast';

const SNOOZES = 'daydiff.must-snoozes';
const ACTION_GROUP = 'daydiff-must-actions';
const ACTION_SNOOZE = 'snooze-30';
const SCHEDULED = 'daydiff.must-scheduled';

type NextReminder = { enabled: boolean; bySlot: Map<string, number> };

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

async function loadWanted(now: Date, exact: boolean, saved: Scheduled[]) {
  const cut = Number(await settingGet('day_cut_hour') ?? '4');
  const book = dayKeyFor(now, cut);
  const range = IDBKeyRange.bound(book, addDays(book, PLAN_AHEAD_DAYS));
  const [slots, tasks, reports] = await Promise.all([
    byIndex('plan_slot', 'by_date', range), all('task'),
    (await getDb()).getAll('diff_report', range),
  ]);
  const taskById = new Map(tasks.map(task => [task.id, task]));
  const closed = new Set(reports.filter(report => report.confirmed_at).map(report => report.date));
  const forwarded = new Set(slots.flatMap(slot => slot.shifted_from_id ? [slot.shifted_from_id] : []));
  const candidates = slots.filter(slot => slot.priority === 'must' && !slot.shifted_to_date && !closed.has(slot.date) && !forwarded.has(slot.id));
  const reviewed = candidates.some(slot => slot.date === book) ? await previewDay(book) : null;
  const resolved = new Set(reviewed?.items.filter(row =>
    ['done', 'overrun', 'early', 'partial', 'missed', 'excluded', 'dropped'].includes(row.bucket)).map(row => row.plan_slot_id));
  const plans = candidates.flatMap(slot => {
    const task = slot.task_id ? taskById.get(slot.task_id) : undefined;
    return resolved.has(slot.id) || task?.hold || task?.deadline_completed_on || task?.state === 'done' || task?.state === 'dropped'
      ? [] : [{ slot, title: task?.title ?? '打开今日计划查看' }];
  });
  const revisionBySlot = new Map(plans.map(({ slot }) => [slot.id, slot.reminder_revision]));
  const alarms = [...mustAlarms(plans, cut, snoozesFor(book), { now: now.getTime(), book, saved }),
    ...taskAlarms(tasks, localISODate(now))];
  return { book, wanted: indexAlarms(alarms, revisionBySlot, exact) };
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
  const pendingIds = new Set(ours.map(row => row.id));
  const elapsed = saved.filter(row => row.at <= now.getTime() && !pendingIds.has(row.id));
  if (!enabled) {
    const ids = [...new Set([...ours, ...visible].map(row => row.id))];
    if (ids.length) await notifications.cancel({ notifications: ids.map(id => ({ id })) });
    if (saved.length) localStorage.setItem(SCHEDULED, JSON.stringify(elapsed));
    return { enabled, bySlot };
  }
  const exact = await notifications.checkExactNotificationSetting()
    .then(result => result.exact_alarm === 'granted').catch(() => false);
  const { book, wanted } = await loadWanted(now, exact, saved);
  const sent = elapsed.filter(row => row.date >= book);
  const { cancel, keep, add } = planNotifications(wanted, ours, visible, sent, now.getTime());
  if (cancel.size) await notifications.cancel({ notifications: [...cancel].map(id => ({ id })) });
  const scheduled = add.length ? await notifications.schedule({ notifications: add.map(alarm => ({
    id: alarm.id, title: alarm.title, body: alarm.body, actionTypeId: alarm.key.startsWith('management:') ? undefined : ACTION_GROUP,
    schedule: { at: new Date(alarm.at), allowWhileIdle: true },
    extra: { date: alarm.date, ids: alarm.ids, signature: alarm.signature, revisions: alarm.revisions },
  })) }) : null;
  const added = new Set(scheduled?.notifications.map(row => row.id));
  const pendingNow = [...wanted.values()].filter(row => added.has(row.id) || keep.has(row.id));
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
    if (ids.every(id=>id.startsWith('task:'))) {
      const target = ids.length === 1 ? '#/tasks?id='+encodeURIComponent(ids[0].slice(5)) : '#/tasks?filter='+encodeURIComponent('待跟进');
      if (ids.length > 1 && window.location.hash === target) {
        window.dispatchEvent(new Event('daydiff:tasks-filter'));
      } else window.location.hash = target;
      return;
    }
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
        const matchingIds = new Set(matching);
        const next = snoozesFor(book).map(row => ({ ...row, ids: row.ids.filter(id => !matchingIds.has(id)) }))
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
