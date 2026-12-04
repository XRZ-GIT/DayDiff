import { expect, it } from 'vitest';
import { reviewActionLink, routeDate, routeQuery } from './route';

it('结账提醒和待判提醒打开对应账本，能跳到提醒指向的那一格', () => {
  const today = '2026-12-03';
  const yesterday = '2026-12-02';
  const close = routeQuery(reviewActionLink('settle.day', today)!);
  expect(routeDate(close.get('d'), yesterday, today)).toEqual({ value: today, invalid: false });
  const judge = routeQuery(reviewActionLink('ask.unknown', today, 'plan_3')!);
  expect([judge.get('d'), judge.get('item')]).toEqual([today, 'plan_3']);
});
