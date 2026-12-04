import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, installWeekMonday } from './db';

/** feature-gap A4：锚点不能再是某个写死的历史日期，否则新用户第一次铺底图就错一周 */
describe('学期锚点默认落在安装当周', () => {
  it('周三装 → 退到这周周一', () => {
    expect(installWeekMonday(new Date('2026-11-25T10:00:00'))).toBe('2026-11-23');
  });
  it('周日装 → 退到六天前那个周一（不是下周）', () => {
    expect(installWeekMonday(new Date('2026-11-29T22:30:00'))).toBe('2026-11-23');
  });
  it('正好周一装 → 就是当天', () => {
    expect(installWeekMonday(new Date('2026-12-07T00:30:00'))).toBe('2026-12-07');
  });
  it('默认表里不再有写死的 2026-03-02', () => {
    expect(DEFAULT_SETTINGS.anchor_date).not.toBe('2026-03-02');
    expect(DEFAULT_SETTINGS.anchor_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
