import { afterEach, expect, it, vi } from 'vitest';
import type { LocalNotificationSchema } from '@capacitor/local-notifications';
import { MUST_NOTIFY_SETTING, mustAlarms } from '../core/mustNotify';
import { all, clearAll, get, settingSet } from '../db/db';
import { createManaged,changeTask } from '../db/management';
import { purgeSlot, shiftSlotToDate } from '../db/day';
import { ruleOutcome } from '../db/diff';
import { planNewTask, setPlanPriority, setPlanReminder } from '../db/task';
import { kbJson } from '../db/testutil';
import { installKb } from '../kb/loader';
import { listenMustNotifications, syncMustNotifications } from './mustNotify';

const bridge = vi.hoisted(() => ({
  pending: new Map<number, LocalNotificationSchema>(),
  delivered: new Map<number, LocalNotificationSchema>(),
  open: vi.fn(),
  exact: false,
  allowed: true,
}));

vi.mock('../core/native', () => ({
  isAndroid: () => true,
  nativeCheck: async () => bridge.allowed ? 'granted' : 'denied',
  loadNotifications: async () => ({
    checkExactNotificationSetting: async () => ({ exact_alarm: bridge.exact ? "granted" : "denied" }),
    getPending: async () => ({ notifications: [...bridge.pending.values()] }),
    getDeliveredNotifications: async () => ({ notifications: [...bridge.delivered.values()].map(({ id, title, body }) => ({ id, title, body })) }),
    schedule: async ({ notifications }: { notifications: LocalNotificationSchema[] }) => {
      for (const row of notifications) bridge.pending.set(row.id, row);
      return { notifications: notifications.map(row => ({ id: row.id })) };
    },
    cancel: async ({ notifications }: { notifications: { id: number }[] }) => {
      for (const row of notifications) {
        bridge.pending.delete(row.id);
        bridge.delivered.delete(row.id);
      }
    },
    registerActionTypes: async () => {},
    addListener: async (_event: string, handle: unknown) => { bridge.open(handle); return { remove: vi.fn() }; },
  }),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  bridge.pending.clear();
  bridge.delivered.clear();
  bridge.open.mockClear();
  bridge.allowed = true;
  bridge.exact = false;
});

it('跟进与截止共用一次通知，打开详情，完成取消，撤销恢复，拒绝权限不重复',async()=>{
  await clearAll();
  await installKb(true,kbJson());
  const cache = new Map<string,string>();
  vi.stubGlobal('localStorage',{getItem:(key:string)=>cache.get(key)??null,setItem:(k:string,v:string)=>cache.set(k,v)});
  vi.stubGlobal('window',{location:{hash:''},setTimeout:()=>0});
  vi.useFakeTimers({toFake:['Date']});
  vi.setSystemTime(new Date(2026,11,3,8,0));
  const day='2026-12-03';
  await settingSet(MUST_NOTIFY_SETTING,'1');
  const result=await createManaged('交报告',{due_date:day,alerts:[0]});
  const held=await changeTask(result.row,{action:'hold',kind:'waiting',follow:day,preview:[]},day,day);
  await syncMustNotifications();
  await syncMustNotifications();
  expect(bridge.pending.size).toBe(1);
  const notification=[...bridge.pending.values()][0];
  expect(notification.schedule?.at).toEqual(new Date(2026,11,3,9,0));
  bridge.exact = true;
  await syncMustNotifications();
  expect(bridge.pending.size).toBe(1);
  expect(bridge.pending.get(notification.id)?.extra.signature).not.toBe(notification.extra.signature);
  await listenMustNotifications();
  await bridge.open.mock.calls[0][0]({actionId:'tap',notification});
  expect(window.location.hash).toBe('#/tasks?id='+result.row.id);
  const finished=await changeTask(held.row,{action:'finish',preview:[]},day,day);
  await syncMustNotifications();
  expect(bridge.pending.size).toBe(0);
  await finished.revert();
  await syncMustNotifications();
  expect(bridge.pending.size).toBe(1);
  bridge.allowed=false;
  await syncMustNotifications();
  expect(bridge.pending.size).toBe(0);
});

it('临近开始与合并时刻后新增的计划只补提醒一次，并尊重手选提醒时间', async () => {
  await clearAll();
  await installKb(true, kbJson());
  const cache = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (k: string) => cache.get(k) ?? null, setItem: (k: string, v: string) => cache.set(k,v) });
  vi.useFakeTimers({ toFake: ['Date'] });
  const day = '2026-12-03';
  const at = (time: string) => new Date(day + 'T' + time);
  vi.setSystemTime(at('14:00'));
  await settingSet(MUST_NOTIFY_SETTING, '1');
  const timed = (await planNewTask({ title: '临时会议' }, day, { priority: 'must', start_time: '14:10' })).slot!;
  const manual = (await planNewTask({ title: '自选时刻' }, day, { priority: 'must', start_time: '14:12', remind_at: '14:08' })).slot!;
  const loose = (await planNewTask({ title: '整理' }, day, { priority: 'must' })).slot!;
  const first = await syncMustNotifications();
  expect(first.bySlot.get(timed.id)).toBe(at('14:00:05').getTime());
  expect(first.bySlot.get(manual.id)).toBe(at('14:08').getTime());
  expect(first.bySlot.get(loose.id)).toBe(at('16:30').getTime());
  vi.setSystemTime(at('14:00:02'));
  expect((await syncMustNotifications()).bySlot.get(timed.id)).toBe(first.bySlot.get(timed.id));
  bridge.pending.clear();
  vi.setSystemTime(at('17:00'));
  const extra = (await planNewTask({ title: '补寄文件' }, day, { priority: 'must' })).slot!;
  expect([...(await syncMustNotifications()).bySlot]).toEqual([[extra.id, at('17:00:05').getTime()]]);
  expect([...bridge.pending.values()][0].extra.ids).toEqual([extra.id]);
  bridge.pending.clear();
  vi.setSystemTime(at('17:01'));
  await syncMustNotifications();
  expect(bridge.pending.size).toBe(0);
});

it('默认提前 15 分钟，未定时间合在 16:30，凌晨按账本日期换到次日', async () => {
  await clearAll();
  await installKb(true, kbJson());
  const date = '2026-12-03';
  const [timed, loose, other, early] = await Promise.all([
    planNewTask({ title: '交材料' }, date, { priority: 'must', start_time: '15:00' }),
    planNewTask({ title: '发邮件' }, date, { priority: 'must' }),
    planNewTask({ title: '回电话' }, date, { priority: 'must' }),
    planNewTask({ title: '处理夜班' }, date, { priority: 'must', start_time: '00:05' }),
  ]);
  const plans = [timed, loose, other, early].map(row => ({ slot: row.slot!, title: row.slot!.id }));
  const alarms = mustAlarms(plans, 4);
  expect(alarms.find(row => row.ids[0] === timed.slot!.id)?.at).toBe(new Date(2026, 11, 3, 14, 45).getTime());
  expect(alarms.find(row => row.ids.length === 2)?.at).toBe(new Date(2026, 11, 3, 16, 30).getTime());
  expect(alarms.find(row => row.ids[0] === early.slot!.id)?.at).toBe(new Date(2026, 11, 3, 23, 50).getTime());
});

it('系统排期随改时间、完成、顺延、删除、降级和撤销更新，通知可以打开对应事项', async () => {
  await clearAll();
  await installKb(true, kbJson());
  const cache = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => cache.get(key) ?? null, setItem: (key: string, value: string) => cache.set(key, value) });
  vi.stubGlobal('window', { location: { hash: '' }, setTimeout: () => 0 });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 3, 10, 0));
  const date = '2026-12-03';
  const timed = (await planNewTask({ title: '上传作业' }, date, { priority: 'must', start_time: '15:00' })).slot!;
  const loose = (await planNewTask({ title: '回复消息' }, date, { priority: 'must' })).slot!;
  await syncMustNotifications();
  expect(bridge.pending.size).toBe(0);
  await settingSet(MUST_NOTIFY_SETTING, '1');
  await syncMustNotifications();
  const forSlot = (id: string) => [...bridge.pending.values()].find(row => row.extra?.ids.includes(id));
  const original = forSlot(timed.id)!;
  expect(bridge.pending.size).toBe(2);
  await listenMustNotifications();
  const handle = bridge.open.mock.calls[0][0];
  await handle({ actionId: 'tap', notification: original });
  expect(window.location.hash).toBe('#/today?d=2026-12-03&plan=' + timed.id);
  await handle({ actionId: 'snooze-30', notification: original });
  expect(forSlot(timed.id)?.schedule?.at).toEqual(new Date(2026, 11, 3, 10, 30));
  // Remove the snoozed task and verify that the parked alarm is canceled.
  await ruleOutcome({ plan_slot_id: timed.id, task_id: timed.task_id, date, state: 'done' });
  await syncMustNotifications();
  expect(forSlot(timed.id)).toBeUndefined();
  const revertTime = await setPlanReminder(loose.id, '14:20');
  await syncMustNotifications();
  expect(forSlot(loose.id)?.schedule?.at).toEqual(new Date(2026, 11, 3, 14, 20));
  vi.setSystemTime(new Date(2026, 11, 3, 14, 21));
  bridge.pending.delete(forSlot(loose.id)!.id);
  await revertTime!();
  await syncMustNotifications();
  expect(forSlot(loose.id)?.schedule?.at).toEqual(new Date(2026, 11, 3, 16, 30));
  const shift = await shiftSlotToDate(loose.id, '2026-12-04');
  await syncMustNotifications();
  expect(forSlot(loose.id)).toBeUndefined();
  expect(forSlot(shift!.copy.id)?.schedule?.at).toEqual(new Date(2026, 11, 4, 16, 30));
  const undo = await setPlanPriority(shift!.copy.id, 'normal');
  await syncMustNotifications();
  expect(bridge.pending.size).toBe(0);
  await undo!();
  await syncMustNotifications();
  expect(bridge.pending.size).toBe(1);
  await purgeSlot(shift!.copy.id);
  await syncMustNotifications();
  expect(forSlot(shift!.copy.id)).toBeUndefined();
  expect(await get('plan_slot', shift!.copy.id)).toBeUndefined();
  expect((await all('plan_slot')).some(slot => slot.id === timed.id)).toBe(true);
  bridge.allowed = false;
  await syncMustNotifications();
  expect(bridge.pending.size).toBe(0);
});

it.each([false, true])('今天改时覆盖已送达的提醒，且撤销可恢复原状态（已延后=%s）', async snoozed => {
  await clearAll();
  await installKb(true, kbJson());
  const cache = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => cache.get(key) ?? null, setItem: (key: string, value: string) => cache.set(key, value) });
  vi.stubGlobal('window', { setTimeout: () => 0 });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 3, 12));
  const slot = (await planNewTask({ title: '交材料' }, '2026-12-03', { priority: 'must', start_time: '13:15' })).slot!;
  await settingSet(MUST_NOTIFY_SETTING, '1');
  await syncMustNotifications();
  const old = [...bridge.pending.values()][0];
  vi.setSystemTime(new Date(2026, 11, 3, 13, 1));
  bridge.pending.delete(old.id);
  bridge.delivered.set(old.id, old);
  await listenMustNotifications();
  const handle = bridge.open.mock.calls[0][0];
  if (snoozed) {
    await handle({ actionId: 'snooze-30', notification: old });
    expect([...bridge.pending.values()].map(row => row.schedule?.at)).toEqual([new Date(2026, 11, 3, 13, 31)]);
  }
  const revert = (await setPlanReminder(slot.id, '18:00'))!;
  const at = new Date(2026, 11, 3, 18);
  expect((await syncMustNotifications()).bySlot.get(slot.id)).toBe(at.getTime());
  expect([...bridge.pending.values()].map(row => row.schedule?.at)).toEqual([at]);
  expect(bridge.delivered.has(old.id)).toBe(false);
  await handle({ actionId: 'snooze-30', notification: old });
  expect([...bridge.pending.values()].map(row => row.schedule?.at)).toEqual([at]);
  await revert();
  expect((await syncMustNotifications()).bySlot.get(slot.id)).toBe(snoozed ? new Date(2026, 11, 3, 13, 31).getTime() : undefined);
});
