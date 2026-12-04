import { describe, expect, it } from 'vitest';
import { buildAxis, packColumns, placeInWindow, type AxisGap, type AxisItem, type AxisSource } from './axis';
import { windowFrom } from './quicklog';

const src = (over: Partial<AxisSource> & { id: string; kind: AxisSource['kind'] }): AxisSource => ({
  start_time: '10:00', end_time: '11:00', minutes: 60, title: over.id, ...over,
});

describe('今日时间轴几何（PRD §5 首屏、design §4.4）', () => {
  it('底图占掉的时间不吃「可计划」，计划本身不吃', () => {
    const a = buildAxis([
      src({ id: '高数', kind: 'baseline', start_time: '08:00', end_time: '10:00', minutes: 120 }),
      src({ id: '真题', kind: 'plan', start_time: '14:00', end_time: '15:00', minutes: 60 }),
    ]);
    // 窗口铺满 07:00–23:00=960（排一件事也不会把一天缩成一格），底图 120 → 可计划 840
    expect([a.from_min, a.to_min, a.free_min, a.planned_min]).toEqual([420, 1380, 840, 60]);
    expect(a.load).toBeCloseTo(60 / 840, 5);
    expect(a.gaps).toEqual([{ start: 420, end: 480, min: 60 }, { start: 600, end: 1380, min: 780 }]);
    // 画布上把计划块挖掉后剩三段空隙，「空隙 Nmin」才不会压在块底下
    expect(a.draw_gaps).toEqual([
      { start: 420, end: 480, min: 60 }, { start: 600, end: 840, min: 240 }, { start: 900, end: 1380, min: 480 },
    ]);
  });

  it('记了 45 分钟的那格，剩下 45 分钟重新变成空隙（PRD §5 顶部数字会退回）', () => {
    const a = buildAxis([
      src({ id: '真题', kind: 'plan', start_time: '10:00', end_time: '11:30', minutes: 90 }),
      src({ id: '实录', kind: 'actual', start_time: '10:00', end_time: '10:45', minutes: 45 }),
    ]);
    expect(a.gaps).toEqual([{ start: 420, end: 600, min: 180 }, { start: 645, end: 1380, min: 735 }]);
    expect(a.free_min).toBe(915);
    // 记过的 45 分钟从额度里扣掉，没记的那 45 分钟还留在空隙里
    expect(a.gaps.some(g => g.start <= 630 && g.end >= 640)).toBe(false);
  });

  it('清单轨（没时段）不进轴，也不占额度', () => {
    const a = buildAxis([
      src({ id: '回邮件', kind: 'plan', start_time: null, end_time: null, minutes: 20 }),
      src({ id: '线代', kind: 'baseline', start_time: '08:00', end_time: '09:30', minutes: 90 }),
    ]);
    expect(a.items.map(i => i.id)).toEqual(['线代']);
    expect([a.from_min, a.to_min]).toEqual([420, 1380]);   // 窗口不跟着内容收缩
    expect(a.free_min).toBe(960 - 90);
  });

  it('早于 07:00 的早读把窗口往前撑，晚于 23:00 的往后撑', () => {
    const a = buildAxis([
      src({ id: '早读', kind: 'baseline', start_time: '06:00', end_time: '06:45', minutes: 45 }),
      src({ id: '夜谈', kind: 'unplanned', start_time: '23:10', end_time: '23:50', minutes: 40 }),
    ]);
    expect([a.from_min, a.to_min]).toEqual([360, 1440]);
  });

  it('重叠排到 3 列，第 4 件收进＋N 胶囊而不是压成 12px 细条', () => {
    const four = ['a', 'b', 'c', 'd'].map(id => src({ id, kind: 'plan', start_time: '14:00', end_time: '15:00' }));
    const a = buildAxis(four, { maxCols: 3 });
    expect(a.items.filter(i => !i.overflow).map(i => i.col)).toEqual([0, 1, 2]);
    expect([a.overflow_cnt, a.items.find(i => i.overflow)?.id]).toEqual([1, 'd']);
    expect(a.items.filter(i => !i.overflow).every(i => i.cols === 3)).toBe(true);
    // 溢出的那件不占额度也不画，但它仍在 items 里，胶囊点开看得见
    expect(a.planned_min).toBe(180);
  });

  it('手机上两列就够，第三列并进＋N', () => {
    const a = buildAxis(['a', 'b', 'c'].map(id => src({ id, kind: 'plan' })), { maxCols: 2 });
    expect(a.overflow_cnt).toBe(1);
    expect(a.items.filter(i => !i.overflow).length).toBe(2);
  });

  it('不重叠的块各占整宽', () => {
    const a = buildAxis([
      src({ id: '早', kind: 'plan', start_time: '08:00', end_time: '09:00' }),
      src({ id: '晚', kind: 'plan', start_time: '20:00', end_time: '21:00' }),
    ]);
    expect(a.items.every(i => i.cols === 1 && i.col === 0)).toBe(true);
    // 计划不吃额度（PRD §4.2），所以空隙按整个窗口算；画布上才把两块计划挖掉
    expect(a.gaps.map(g => g.min)).toEqual([960]);
    expect(a.draw_gaps.map(g => [g.start, g.end])).toEqual([[420, 480], [540, 1200], [1260, 1380]]);
  });

  it('跨日的实录按当天末尾截断，时长还在 minutes 里', () => {
    const a = buildAxis([src({ id: '夜', kind: 'unplanned', start_time: '22:00', end_time: '02:00', minutes: 240 })]);
    expect([a.items[0].start, a.items[0].end, a.items[0].minutes]).toEqual([1320, 1440, 240]);
    expect(a.to_min).toBe(1440);
  });

  it('完全没格子的一天：给一个默认窗口，空隙就是整个窗口', () => {
    const a = buildAxis([]);
    expect([a.from_min, a.to_min, a.free_min, a.planned_min, a.load]).toEqual([420, 1380, 960, 0, 0]);
  });

  it('空隙为零时不算超载比例（除零不给个假 0%）', () => {
    const a = buildAxis([src({ id: '满', kind: 'baseline', start_time: '07:00', end_time: '23:00', minutes: 960 })]);
    expect([a.free_min, a.load]).toEqual([0, null]);
  });

  it('两件事排进同一段空隙：load 150%，就是 UI 那句「计划超载 150%」的来路（PRD §4.2 的 120% 线）', () => {
    const a = buildAxis([
      src({ id: '底', kind: 'baseline', start_time: '07:00', end_time: '19:00', minutes: 720 }),
      src({ id: 'p1', kind: 'plan', start_time: '19:00', end_time: '22:00', minutes: 180 }),
      src({ id: 'p2', kind: 'plan', start_time: '19:00', end_time: '22:00', minutes: 180 }),
    ]);
    expect([a.free_min, a.planned_min]).toEqual([240, 360]);
    expect(a.load).toBeCloseTo(1.5, 5);
    expect(a.load! > 1.2).toBe(true);
  });

  it('packColumns 不改动输入顺序，只标列号', () => {
    const items: AxisItem[] = [
      { id: 'x', kind: 'plan', title: 'x', start_time: '14:00', end_time: '15:00', minutes: 60, start: 840, end: 900, col: 0, cols: 1, overflow: false },
      { id: 'y', kind: 'plan', title: 'y', start_time: '09:00', end_time: '10:00', minutes: 60, start: 540, end: 600, col: 0, cols: 1, overflow: false },
    ];
    packColumns(items, 3);
    expect(items.map(i => i.col)).toEqual([0, 0]);
    expect(items.every(i => !i.overflow)).toBe(true);
  });
});

/** 用户 11-24：「完全没时间点就排在最前面，被其他事情占了那块地方就顺延到后面，上午下午晚上这种模糊时间也应匹配」 */
describe('没定钟点的话落在哪一格（placeInWindow）', () => {
  const g = (start: number, end: number): AxisGap => ({ start, end, min: end - start });
  const open = [g(420, 480), g(600, 750), g(900, 1140)];   // 07:00-08:00 / 10:00-12:30 / 15:00-19:00

  it('上午 → 当天上午的第一个空档（07:00-08:00 那段在 8 点前就结束了，取 10:00）', () => {
    expect(placeInWindow(open, windowFrom('上午')!, null)).toMatchObject({ start: 600, end: null, deferred: false });
  });
  it('下午 → 12:00 以后第一个空档，不是回到早上', () => {
    expect(placeInWindow(open, windowFrom('下午')!, null)).toMatchObject({ start: 900, deferred: false });
  });
  it('晚上 → 18:00 以后：只剩 15:00-19:00 那段，就从 18:00 起', () => {
    expect(placeInWindow([g(900, 1140)], windowFrom('晚上')!, null)?.start).toBe(1080);
  });
  it('给了时长、第一段装不下 → 顺延到装得下的那段，并把原因写在 deferred 上', () => {
    const r = placeInWindow(open, 420, 90);
    expect([r?.start, r?.end, r?.deferred]).toEqual([600, 690, true]);
  });
  it('一天都装不下 → 返回 null，由页面说「先腾一格或挪到别天」，不许硬压别人的格子', () => {
    expect(placeInWindow([g(420, 450)], 420, 120)).toBeNull();
    expect(placeInWindow([], 420, null)).toBeNull();
  });
  it('模糊时段各有一个锚点，读不到词就返回 null（不猜）', () => {
    expect(['上午', '中午', '下午', '傍晚', '晚上'].map(w => [w, windowFrom(w)])).toEqual([
      ['上午', 480], ['中午', 660], ['下午', 780], ['傍晚', 1020], ['晚上', 1080]]);
    expect(windowFrom('随时')).toBeNull();
    expect(windowFrom(null)).toBeNull();
  });
});
