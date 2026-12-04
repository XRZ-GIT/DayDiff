import { describe, expect, it } from 'vitest';
import { bucketCounts, bucketSegments, hourBuckets, planActualByCount } from './charts';

/**
 * 图表算子的自证（用户反馈④′「文字太多、缺直观图表」）。
 * 图最容易出错的地方不是画，是分母：把 0 当 24%、把没结账的天算进柱高，都是"看起来对"的假图。
 */
describe('bucketSegments · 对账堆叠条', () => {
  it('按账上顺序给出段，百分比之和为 100', () => {
    const segs = bucketSegments({ done: 180, missed: 60, unplanned: 60 });
    expect(segs.map(s => s.bucket)).toEqual(['done', 'missed', 'unplanned']);
    expect(segs.reduce((s, x) => s + x.pct, 0)).toBeCloseTo(100, 1);
  });

  it('0 与负数不成段：没做就是没有这一段，不画一根 0% 的假条', () => {
    expect(bucketSegments({ done: 30, missed: 0, unknown: -5 })).toHaveLength(1);
  });

  it('全 0 返回空数组，UI 要显示空态而不是除零', () => {
    expect(bucketSegments({})).toEqual([]);
    expect(bucketSegments({ done: 0, missed: 0 })).toEqual([]);
  });

  it('「这次不算」(excluded) 不上条：它改分母，不占时间', () => {
    expect(bucketSegments({ done: 60, excluded: 120 }).map(s => s.bucket)).toEqual(['done']);
  });
});

describe('bucketCounts / planActualByCount · 报告按件说（11-26 用户：报告不该再以 min/h 为主）', () => {
  it('每一桶给件数与占比，顺序与分钟版一致', () => {
    const segs = bucketCounts({ done: 6, missed: 3, unknown: 2, unplanned: 1 });
    expect(segs.map(s => [s.bucket, s.n])).toEqual([['done', 6], ['missed', 3], ['unknown', 2], ['unplanned', 1]]);
    expect(segs[0].pct).toBe(50);
    expect(segs.reduce((a, s) => a + s.n, 0)).toBe(12);
  });

  it('空窗口不画空条', () => {
    expect(bucketCounts({})).toEqual([]);
    expect(bucketCounts({ done: 0, missed: 0 })).toEqual([]);
  });

  it('一天一对柱的刻度取最高的那一列，没结账的天是 0', () => {
    const s = planActualByCount([
      { label: '11/24', plan: 3, done: 1 },
      { label: '11/25', plan: 2, done: 0 },
      { label: '11/26', plan: 0, done: 0 },
    ]);
    expect([s.max, s.days]).toEqual([3, 3]);
    expect(s.pairs[2]).toEqual({ label: '11/26', plan: 0, done: 0 });
  });
});

describe('hourBuckets · 时段热力', () => {
  it('一段实录摊到它跨过的小时上，没跨过的小时保持空', () => {
    const cells = hourBuckets([{ start: 600, end: 660, minutes: 60 }]);      // 10:00-11:00
    expect(cells[10].min).toBe(60);
    expect(cells[11].min).toBe(0);
    expect(cells).toHaveLength(24);
  });

  it('按"这一段与每小时的交集"摊：10:30-11:30 是两格各 30 分钟，不是全压进 10 点', () => {
    const cells = hourBuckets([{ start: 630, end: 690, minutes: 60 }]);      // 10:30-11:30
    expect([cells[10].min, cells[11].min]).toEqual([30, 30]);
    const whole = hourBuckets([{ start: 630, end: 660, minutes: 30 }]);      // 10:30-11:00 全在 10 点里
    expect([whole[10].min, whole[11].min]).toEqual([30, 0]);
  });

  it('23:00 跨过午夜只画当天那 60 分钟：次日的不涂回今天', () => {
    const cells = hourBuckets([{ start: 1380, end: 1500, minutes: 120 }]);   // 23:00-01:00
    expect(cells[23].min).toBe(60);
    expect(cells[0].min).toBe(0);
    const stored = hourBuckets([{ start: 1380, end: 60, minutes: 120 }]);    // 同一件事写成 end<start
    expect(stored[23].min).toBe(60);
    expect(stored[0].min).toBe(0);
  });

  it('深浅按本周最忙那一格折算，不是绝对线：一周只记三小时也看得见形状', () => {
    const cells = hourBuckets([{ start: 540, end: 600, minutes: 60 }]);      // 9 点一小时
    expect(cells[9].level).toBe(3);                                          // 它就是峰值
    const mixed = hourBuckets([
      { start: 540, end: 600, minutes: 60 },
      { start: 840, end: 860, minutes: 20 },                                  // 14 点二十分钟
    ]);
    expect([mixed[9].level, mixed[14].level]).toEqual([3, 1]);
  });

  it('没记录就是 24 格全空，不涂成"这些小时都闲"', () => {
    expect(hourBuckets([]).every(c => c.min === 0 && c.level === 0)).toBe(true);
  });

  it('minutes≤0 的脏数据不进图', () => {
    expect(hourBuckets([{ start: 600, end: 600, minutes: 0 }])[10].min).toBe(0);
  });
});
