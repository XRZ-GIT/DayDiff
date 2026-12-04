import { describe, expect, it } from 'vitest';
import { cardLines } from './shareCard';

/** B4：分享卡的数字口径要和报告页一致（11-26 起大数字是按件算的完成度），且空账不许装作「做完了 0%」。 */
describe('cardLines（分享卡的数字口径）', () => {
  const base = {
    label: '11/23 – 11/29', planned_min: 300, done_min: 180,
    unplanned_min: 40, unknown_min: 20, rate: 0.6, done_cnt: 6, planned_cnt: 10,
    settledDays: 5, windowDays: 7,
  };

  it('顺序固定：品牌、区间、大数字、三行读数、页脚', () => {
    expect(cardLines(base).map(l => l.kind)).toEqual(['brand', 'title', 'big', 'stat', 'stat', 'stat', 'foot']);
  });

  it('大数字读的是件数率，超 100% 印 100%+ 而不是印 117%', () => {
    expect(cardLines({ ...base, rate: 1.17 })[2].text).toBe('100%+');
    expect(cardLines({ ...base, rate: 0.4 })[2].text).toBe('40%');
    expect(cardLines({ ...base, rate: null })[2].text).toBe('没数');
  });

  it('第一行读数按件说，分钟只当补充', () => {
    expect(cardLines(base)[3].text).toBe('做成 6/10 件 · 排了 5h');
  });

  it('一天都没结账：如实说「还没结过账」', () => {
    const empty = cardLines({
      ...base, planned_min: 0, done_min: 0, rate: null, done_cnt: 0, planned_cnt: 0,
      unplanned_min: 0, unknown_min: 0, settledDays: 0,
    });
    expect(empty[2].text).toBe('—');
    expect(empty[3].text).toBe('这段还没结过账');
  });

  it('页脚把口径写在图上，别人不用点进来才晓得怎么算的', () => {
    expect(cardLines(base)[6].text).toContain('做成件数 / 排了件数');
  });

  it('结账天数与窗口长度同一行', () => {
    expect(cardLines(base)[5].text).toBe('5/7 天已结账');
  });
});
