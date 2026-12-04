import { describe, expect, it } from 'vitest';
import { loopNote, loopPrimary, loopsSummary, loopsTop, type LoopItem } from './loops';

const B = '2026-11-27';

const row = (o: Partial<LoopItem> = {}): LoopItem => ({
  key: 'p1', slot_id: 'p1', task_id: 't1', title: '交表格', date: '2026-11-25',
  min: 30, status: 'missed', due_date: null, shift_count: 0, ...o,
});

describe('欠着要办的那一列怎么说话（用户 11-26）', () => {
  it('过期说天数，到期说今天还是明天', () => {
    expect(loopNote(row({ status: 'overdue', due_date: '2026-11-25' }), B)).toBe('过期 2 天');
    expect(loopNote(row({ status: 'due', due_date: B, date: null, slot_id: null }), B)).toBe('今天到期');
    expect(loopNote(row({ status: 'due', due_date: '2026-11-28', date: null, slot_id: null }), B)).toBe('明天到期');
  });

  it('没做成与没判定是两句话，不许混', () => {
    expect(loopNote(row({ status: 'missed' }), B)).toBe('排在 11/25 没做');
    expect(loopNote(row({ status: 'unsettled' }), B)).toBe('排在 11/25 没判定');
    expect(loopNote(row({ status: 'missed', min: 0 }), B)).toBe('排在 11/25 没做成');
  });

  it('从没排过的不说成欠账', () => {
    expect(loopNote(row({ status: 'never', date: null, slot_id: null }), B)).toBe('还没排过');
  });

  it('排过的按钮是「挪」，没排过的是「排」', () => {
    expect([loopPrimary(row()), loopPrimary(row({ slot_id: null, status: 'never' }))]).toEqual(['shift', 'place']);
  });

  it('折叠只给最前几条', () => {
    const rows = [row({ key: 'a' }), row({ key: 'b' }), row({ key: 'c' }), row({ key: 'd' }), row({ key: 'e' })];
    expect(loopsTop(rows, 3).map(r => r.key)).toEqual(['a', 'b', 'c']);
  });

  it('顶部计数把这几类的数量分开报', () => {
    const rows = [
      row({ key: '1', status: 'missed' }),
      row({ key: '2', status: 'unsettled', date: '2026-11-26' }),
      row({ key: '3', status: 'due', due_date: '2026-11-28', date: null, slot_id: null }),
      row({ key: '4', status: 'never', date: null, slot_id: null }),
    ];
    expect(loopsSummary(rows, B)).toBe('没做成 1 · 到期 1 · 没判定 1 · 没排 1（截至 11/28）');
  });
});
