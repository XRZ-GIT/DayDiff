import { describe, expect, it } from 'vitest';
import { dueAlarms, fireKey } from './alarm';

/**
 * 11-25 自检的结论落在这里：通知只在**页面开着**时发，且同一条规则当天只喊一次。
 * 上一版靠 `at > now` 挑未来——可 openReminders 只返回已经进入提前量窗口的草稿，
 * 两者永远错开，一条也发不出去。现在改成扫一次、发一次、记住一次。
 */
describe('dueAlarms（当天只发一次）', () => {
  const items = [{ rule_id: 'before_routine:88' }, { rule_id: 'day_close' }, { rule_id: 'insight' }];

  it('没发过的都算待发', () => {
    expect(dueAlarms(items, new Set())).toEqual(['before_routine:88', 'day_close', 'insight']);
  });
  it('发过的不再发', () => {
    expect(dueAlarms(items, new Set(['day_close']))).toEqual(['before_routine:88', 'insight']);
  });
  it('全发过就是空，定时器白跑一趟也不该重复打扰', () => {
    expect(dueAlarms(items, new Set(items.map(i => i.rule_id)))).toEqual([]);
  });
  it('当天的键带着日期，过了夜同一规则还能再喊', () => {
    expect(fireKey('2026-11-25', 'day_close')).toBe('daydiff-alarm:2026-11-25:day_close');
    expect(fireKey('2026-11-26', 'day_close')).not.toBe(fireKey('2026-11-25', 'day_close'));
  });
});
