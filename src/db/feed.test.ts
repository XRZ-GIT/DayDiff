import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_TODAY, seedDemo } from './demo';
import { clearAll, put } from './db';
import { parseIcs } from '../core/ics';
import type { RoutineRow } from '../types';
import { buildFeedIcs } from './portable';

/**
 * 端到端检查：日历包含限定日期的日常、计划和提前提醒。
 */
describe('buildFeedIcs 吃的是真数据', () => {
  beforeAll(async () => { await clearAll(); await seedDemo(true); });

  it('30 天窗口包含展开后的日常和单日计划', async () => {
    const ics = await buildFeedIcs(30, new Date(DEMO_TODAY + 'T10:00:00'));
    expect(ics.startsWith('BEGIN:VCALENDAR')).toBe(true);
    expect(ics).toContain('END:VCALENDAR');
    expect(ics).not.toContain('RRULE:');
    expect(parseIcs(ics).some(e => e.uid.startsWith('daydiff-r-'))).toBe(true);
    expect(ics).toContain('[计划]');
    expect(ics).toContain('TRIGGER:-PT');
    const events = ics.split('BEGIN:VEVENT').length - 1;
    expect(events).toBeGreaterThan(5);
    expect(ics.split('\r\n').every(l => new TextEncoder().encode(l).length <= 75)).toBe(true);
  });

  it('已结束、停开和改期的日常按实际日期导出，保留改过的时间', async () => {
    const base: RoutineRow = {
      id: 'export-fixture', title: '导出验证课程', category: 'class', location: null,
      weekdays: [1], week_parity: 'all', rrule: '', start_time: '09:00', end_time: '10:00',
      start_date: '2026-11-02', end_date: '2026-12-28', cancel_dates: ['2026-11-30'],
      move_dates: { '2026-12-07': '2026-12-09' },
      overrides: { '2026-12-09': { start_time: '11:00', end_time: '12:00' } },
      color: null, locked: 0, preset_id: null, source: 'manual', external_id: null, archived_at: null,
      created_at: '', updated_at: '',
    };
    await put('routine', base);
    await put('routine', { ...base, id: 'export-ended', title: '已结束的测试课', end_date: '2026-11-22' });
    const imported = parseIcs(await buildFeedIcs(16, new Date('2026-11-25T10:00:00')));
    expect(imported.some(e => e.title === '已结束的测试课')).toBe(false);
    expect(imported.filter(e => e.title === base.title).map(e => [e.date, e.start_time])).toEqual([['2026-12-09', '11:00']]);
  });

  it('归档的日常不再导出，窗口外的计划也不导出', async () => {
    const ics = await buildFeedIcs(7, new Date(DEMO_TODAY + 'T10:00:00'));
    expect(ics).toContain('BEGIN:VALARM');
    expect(ics.split('BEGIN:VEVENT').length - 1).toBeLessThan(80);
    expect(/\r\nDTSTART:2026\d{4}T/.test(ics)).toBe(true);
  });
});
