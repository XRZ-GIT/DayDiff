import { describe, expect, it } from 'vitest';
import {
  addDays, addMonths, bucketStartFor, canReviewLedger, dayKeyFor, dayLabel, dayWord, diffDays, formatDuration, mergeSpans, minuteOfOffset, offsetOfMinute,
  overlapRatio, parseHM, PLAN_AHEAD_DAYS, round, semesterWeek, spanOf, toHM, weekDates, weekdayOf, weekStart,
} from './date';

it('当天到 18 点才提示对账，凌晨仍可查看前一天', () => {
  const book = '2026-12-03';
  expect(canReviewLedger(book, new Date(2026, 11, 3, 17, 59))).toBe(false);
  expect(canReviewLedger(book, new Date(2026, 11, 3, 18, 0))).toBe(true);
  expect(canReviewLedger(book, new Date(2026, 11, 4, 1, 0))).toBe(true);
  expect(canReviewLedger('2026-12-04', new Date(2026, 11, 3, 23, 0))).toBe(false);
});

describe('日切 04:00（PRD §3.2-5）', () => {
  it('4 点前的记录归前一天', () => {
    expect(dayKeyFor(new Date(2026, 10, 24, 3, 30))).toBe('2026-11-23');
    expect(dayKeyFor(new Date(2026, 10, 24, 3, 59))).toBe('2026-11-23');
    expect(dayKeyFor(new Date(2026, 10, 24, 4, 0))).toBe('2026-11-24');
    expect(dayKeyFor(new Date(2026, 10, 24, 23, 59))).toBe('2026-11-24');
  });

  it('日切把一天重新排成 04:00→04:00，凌晨落在末尾', () => {
    expect(offsetOfMinute(parseHM('04:00'))).toBe(0);
    expect(offsetOfMinute(parseHM('03:59'))).toBe(1439);
    expect(minuteOfOffset(0)).toBe(240);
    expect(weekStart('2026-03-05', true)).toBe('2026-03-02');
    expect(weekDates('2026-03-05')[6]).toBe('2026-03-08');
  });
});

describe('时段几何（时间轴的唯一长度来源）', () => {
  it('跨午夜的班次按次日结束', () => {
    const night = spanOf({ start_time: '22:00', end_time: '06:00' });
    expect(night.minutes).toBe(480);
    expect(night.start).toBe(1080);
    expect(night.end).toBe(1560);
  });

  it('重叠率按较短的一方算', () => {
    const a = spanOf({ start_time: '08:00', end_time: '10:00' });
    const b = spanOf({ start_time: '09:00', end_time: '09:30' });
    expect(round(overlapRatio(a, b), 2)).toBe(1);
    const c = spanOf({ start_time: '10:00', end_time: '11:00' });
    expect(overlapRatio(a, c)).toBe(0);
  });

  it('合并后是连续占用区间', () => {
    const merged = mergeSpans([
      spanOf({ start_time: '09:00', end_time: '10:00' }),
      spanOf({ start_time: '08:00', end_time: '09:15' }),
      spanOf({ start_time: '14:00', end_time: '15:00' }),
    ]);
    expect(merged).toEqual([{ start: 240, end: 360 }, { start: 600, end: 660 }]);
  });
});

describe('文案格式（design §4.3）', () => {
  it('时长一律 4h10m', () => {
    expect(formatDuration(40)).toBe('40min');
    expect(formatDuration(250)).toBe('4h10m');
    expect(formatDuration(240)).toBe('4h');
    expect(formatDuration(0)).toBe('0min');
    expect(formatDuration(-5)).toBe('0min');
  });

  it('HH:MM 互转', () => {
    expect(toHM(545)).toBe('09:05');
    expect(() => parseHM('9:5')).toThrow();
    expect(() => parseHM('24:00')).toThrow();
  });
});

describe('日期算术', () => {
  it('跨月跨年加减', () => {
    expect(addDays('2026-02-28', 1)).toBe('2026-03-01');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(diffDays('2026-03-02', '2026-03-30')).toBe(28);
    expect(weekdayOf('2026-03-02')).toBe(1);
    expect(weekdayOf('2026-03-01')).toBe(7);
    expect(semesterWeek('2026-03-30', '2026-03-02', true)).toBe(5);
  });

  it('非法日期直接报错，不静默 NaN', () => {
    expect(() => addDays('2026-13-01', 1)).toThrow();
  });

  it('日期读成人话：±2 天用相对说法，再远退回周X（11-24 是周二）', () => {
    const r = '2026-11-24';
    expect([dayLabel('2026-11-24', r), dayLabel('2026-11-25', r), dayLabel('2026-11-26', r)]).toEqual(['今天', '明天', '后天']);
    expect([dayLabel('2026-11-23', r), dayLabel('2026-11-22', r)]).toEqual(['昨天', '前天']);
    expect(dayLabel('2026-11-27', r)).toBe('周五');
    expect(dayLabel('2026-12-08', r)).toBe('周二 12/08');
    expect(dayLabel('2026-11-10', r)).toBe('周二 11/10');
    expect(PLAN_AHEAD_DAYS).toBe(30);
  });
});

describe('过零点≠过一天：词跟墙上日历，账本跟日切点（用户 11-26「过零点了这天仍是明天」）', () => {
  const book = '2026-11-26';    // 4 点日切：账本还停在这天
  const wall = '2026-11-27';    // 墙上已是次日凌晨
  it('还没结的那本账叫今晚，不叫昨天', () => {
    expect(dayWord('2026-11-26', book, wall)).toBe('今晚');
  });
  it('过零点后日历那天就是今天', () => {
    expect(dayWord('2026-11-27', book, wall)).toBe('今天');
    expect(dayWord('2026-11-28', book, wall)).toBe('明天');
    expect(dayWord('2026-11-25', book, wall)).toBe('前天');
  });
  it('没跨零点时说法和 dayLabel 一致', () => {
    expect([dayWord('2026-11-25', book, book), dayWord('2026-11-26', book, book), dayWord('2026-11-27', book, book)]).toEqual(['昨天', '今天', '明天']);
  });
  it('日切设成 0 点时根本不会出现「今晚」', () => {
    const zero = dayKeyFor(new Date(2026, 10, 27, 0, 30), 0);
    expect([zero, dayWord(zero, zero, '2026-11-27')]).toEqual(['2026-11-27', '今天']);
  });
  it('夹具把两个锚钉在同一天时不许冒出今晚', () => {
    expect(dayWord('2026-11-24', '2026-11-24', '2026-11-24')).toBe('今天');
  });
});

describe('月档与年档的步长（报告页四档要靠它定位「哪一个月、哪一年」）', () => {
  it('addMonths 月底退回该月最后一天，不跨到别的月', () => {
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonths('2026-03-15', -4)).toBe('2025-11-15');
    expect(addMonths('2026-12-06', 1)).toBe('2027-01-06');
  });
  it('bucketStartFor 每档落到自己的桶起点', () => {
    expect(['day', 'week', 'month', 'year'].map(s => [s, bucketStartFor(s, '2026-11-24')])).toEqual([
      ['day', '2026-11-24'], ['week', '2026-11-23'], ['month', '2026-11-01'], ['year', '2026-01-01']]);
  });
});
