import { expect, it } from 'vitest';
import { indexAlarms, planNotifications } from './notificationPlan';

const alarm = { key: 'slot:a', ids: ['a'], date: '2026-12-22', at: 100, title: '交报告', body: '提醒' };
const wanted = indexAlarms([alarm], new Map(), false);
const [entry] = [...wanted.values()];
const pending = { id: entry.id, title: alarm.title, body: alarm.body, extra: { signature: entry.signature } };

it('相同的待发或已送达通知不重复排期，过期通知不补发', () => {
  const result = planNotifications(wanted, [pending], [], [], 10);
  expect([...result.keep]).toEqual([entry.id]);
  expect(result.add).toEqual([]);
  expect(result.cancel.size).toBe(0);
  expect(planNotifications(wanted, [], [{ ...pending, extra: undefined }], [], 10).add).toEqual([]);
  expect(planNotifications(wanted, [], [], [], 100).add).toEqual([]);
});

it('同一 ID 的旧签名只取消一次，再按新权限排期', () => {
  const exact = indexAlarms([alarm], new Map(), true);
  const result = planNotifications(exact, [pending], [pending], [], 10);
  expect([...result.cancel]).toEqual([entry.id]);
  expect(result.keep.size).toBe(0);
  expect(result.add).toEqual([...exact.values()]);
});

it('已发记录只抑制同版本的普通提醒，主动延后和修改提醒保留', () => {
  const sent = [{ ...entry, at: 5 }];
  const later = indexAlarms([{ ...alarm, key: 'later:a' }], new Map(), false);
  const revised = indexAlarms([alarm], new Map([['a', 'v2']]), false);
  expect(planNotifications(wanted, [], [], sent, 10).add).toEqual([]);
  for (const rows of [later, revised]) {
    expect(planNotifications(rows, [], [], sent, 10).add).toEqual([...rows.values()]);
  }
});
