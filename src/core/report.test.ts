import { describe, expect, it } from 'vitest';
import type { WindowStat } from './detect';
import { EST_ANCHOR, calibLine, capped, pctLabel, weekReport, type RepeatRow, type StalledRow, type WeekReportInput } from './report';
import { sortInsightsFor } from './report';

const stat = (over: Partial<WindowStat> = {}): WindowStat => ({
  planned_min: 240, done_min: 200, missed_min: 45, unknown_min: 0, excluded_min: 0, excluded_cnt: 0,
  unplanned_min: 270, planned_cnt: 7, done_cnt: 5, missed_cnt: 1, unknown_cnt: 0, shift_cnt: 1,
  item_planned_cnt: 7, item_done_cnt: 5, item_own_cnt: 7, item_settled_cnt: 7, item_rate: 5 / 7, unplanned_cnt: 1, timeless_cnt: 0, timeless_min: 0,
  adherence: 0.83, record_trust: 1, days_with_log: 7, days: 7, unknown_ids: [], ...over,
});

const base = (over: Partial<WeekReportInput> = {}): WeekReportInput => ({
  week_start: '2026-11-16', week_end: '2026-11-22', stat: stat(),
  done: [{ title: '习题', min: 45, date: '2026-11-18', inferred: false }],
  stalled: [], repeats: [], holes: [], summary: '总览话', ...over,
});

const block = (r: ReturnType<typeof weekReport>, id: string) => r.blocks.find(b => b.id === id)!;

it('未定时长事务后来做成，周报保留两次排期及实际完成次数', () => {
  const r = weekReport(base({ stalled: [{ title: '归还样本', shift_count: 1, missed_min: 0, times: 2, done: 1,
    first_date: '2026-11-17', last_date: '2026-11-18' }] }));
  expect(block(r, 'stalled').line).not.toContain('一次没做成');
  expect(block(r, 'stalled').rows[0].text).toContain('排 2 次 · 做成 1 次');
});

describe('calibLine', () => {
  it('比值换算成「40 分钟的事做了多少分钟」，不印比值', () => {
    const c = calibLine(1.5, stat());
    expect(c.suggest_min).toBe(60);
    expect(c.line).toContain('低估了 50%');
    expect(c.line).not.toMatch(/1\.5|比值|中位/);
    expect(calibLine(0.5, stat()).line).toContain('排得太宽');
    expect(calibLine(1.1, stat()).suggest_min).toBeNull();
    expect(calibLine(1.1, stat()).line).toContain('估得挺准');
    expect(calibLine(null, stat()).line).toContain('看不出来');
    // 计划块太少时不给结论，哪怕比值很夸张（闸门 2 的样本量口径）
    expect(calibLine(2, stat({ planned_cnt: 2 })).line).toContain('看不出来');
  });

  it('建议时长落在 5 分钟格子上', () => {
    expect(calibLine(1.42, stat()).suggest_min! % 5).toBe(0);
    expect(EST_ANCHOR).toBe(40);
  });
});

describe('一句下周建议（PRD §4.5 的六条规则，取第一个命中的）', () => {
  it('① 还有没确认的：先让人判掉，别的都不提', () => {
    const r = weekReport(base({
      stat: stat({ unknown_cnt: 3, unknown_min: 135 }),
      repeatMiss: { title: '英语单词', days: 4, min: 120 },
    }));
    expect(r.advice_action).toBe('ask.unknown');
    expect(r.advice).toContain('3 条没确认');
  });

  it('② 同一件连着 3 天没做成 → 拆段，段数按 30 分钟切', () => {
    const r = weekReport(base({ repeatMiss: { title: '英语单词', days: 3, min: 90 } }));
    expect(r.advice_action).toBe('task.split');
    expect(r.advice).toContain('拆成 3 段');
    expect(r.advice).toContain('英语单词');
  });

  it('② 不够 60 分钟的碎事不配建议拆段', () => {
    expect(weekReport(base({ repeatMiss: { title: '取快递', days: 3, min: 30 } })).advice_action).toBe('view.report');
  });

  it('③ 一类事务排 4 次做成 1 次 → 量降三成', () => {
    const rep: RepeatRow = { key: 'admin', label: '杂事', times: 4, done: 1, missed_min: 120, shift_count: 1, last_date: '2026-11-20', first_date: '2026-11-16' };
    const r = weekReport(base({ repeats: [rep] }));
    expect(r.advice_action).toBe('task.list_aspect');
    expect(r.advice).toContain('只做成 1 次');
    expect(r.advice).toContain('降三成');
  });

  it('④ 系统性低估 → 换估时', () => {
    const r = weekReport(base({ ratio_median: 1.5 }));
    expect(r.advice_action).toBe('estimate.calib');
    expect(r.advice).toContain('60 分钟');
  });

  it('⑤ 计划外黑洞最大 → 承认它或排进去', () => {
    const r = weekReport(base({ holes: [{ label: '社团', min: 120 }, { label: '手机', min: 30 }] }));
    expect(r.advice_action).toBe('task.to_routine');
    expect(r.advice).toContain('社团');
  });

  it('⑥ 没要改的就直说，不编鼓励话（design §0）', () => {
    const r = weekReport(base());
    expect(r.advice_action).toBe('view.report');
    expect(r.advice).toContain('没有需要改');
    expect(r.advice).not.toMatch(/加油|真棒|继续保持/);
  });

  it('低估是好消息时不催改估时（suggest 只在大于锚点时才当建议）', () => {
    const r = weekReport(base({ ratio_median: 0.5 }));
    expect(r.advice_action).toBe('view.report');
  });
});

describe('七个块的呈现', () => {
  const stalled: StalledRow[] = [
    { title: '报名材料', shift_count: 2, missed_min: 120, times: 3, last_date: '2026-11-20', first_date: '2026-11-03', done: 0 },
  ];
  const repeats: RepeatRow[] = [
    { key: 'study', label: '学习', times: 5, done: 1, missed_min: 60, shift_count: 0, last_date: '2026-11-21', first_date: '2026-11-16' },
    { key: 'admin', label: '杂事', times: 4, done: 1, missed_min: 90, shift_count: 1, last_date: '2026-11-20', first_date: '2026-11-17' },
  ];
  const r = weekReport(base({ stalled, repeats, holes: [{ label: '手机', min: 90 }, { label: '社团', min: 120 }] }));

  it('拖延榜 = S2 认掉的在前 + 类别榜补齐，总长 ≤3，同标题不重', () => {
    const titles = block(r, 'stalled').rows.map(x => x.title);
    expect(titles).toEqual(['报名材料', '杂事', '学习']);
    expect(new Set(titles).size).toBe(3);
  });

  it('做成过的事务在榜上写出「做成 N 次」，只说欠多少会把话说死', () => {
    const rows = block(r, 'stalled').rows;
    expect(rows[2].text).toContain('做成 1 次');
    expect(rows[0].text).not.toContain('做成');
    expect(rows[0].flag).toBe('顺延 ×2');
  });

  it('黑洞榜按时长排序，取前三', () => {
    const rows = block(r, 'hole').rows;
    expect(rows.map(x => x.title)).toEqual(['社团', '手机']);
    expect(rows[0].text).toContain('2h');
  });

  it('推定完成带角标，用户记过的不带', () => {
    const r2 = weekReport(base({
      done: [
        { title: '实验报告', min: 60, date: '2026-11-18', inferred: true },
        { title: '习题', min: 45, date: '2026-11-19', inferred: false },
      ],
    }));
    expect(block(r2, 'done').rows[0].flag).toBe('推定');
    expect(block(r2, 'done').rows[1].flag).toBeUndefined();
    expect(block(r2, 'done').line).toContain('做成 2 件');
  });

  it('做完的只列 6 件，但主句报总数', () => {
    const many = Array.from({ length: 9 }, (_, i) => ({ title: '事' + (i + 1), min: 60 - i * 5, date: '2026-11-1' + (i % 9), inferred: false }));
    const r3 = weekReport(base({ done: many }));
    expect(block(r3, 'done').rows.length).toBe(6);
    expect(block(r3, 'done').line).toContain('做成 9 件');
  });

  it('趋势：没记够的周留可见空格，>100% 封顶在 100', () => {
    const r4 = weekReport(base({
      trend: [
        { label: '周 11/02', rate: null, days: 0 },
        { label: '周 11/09', rate: 0.235, days: 1 },
        { label: '周 11/16', rate: 1.17, days: 7 },
      ],
    }));
    const rows = block(r4, 'trend').rows.map(x => x.text);
    expect(rows[0]).toBe('没记够');
    expect(rows[1]).toBe('没记够');
    expect(rows[2]).toBe('100%（7 天）');
  });

  it('整周没结账：每块都有话说，不留白', () => {
    const r5 = weekReport(base({
      stat: stat({ days_with_log: 0, planned_min: 0, done_min: 0, done_cnt: 0, unplanned_min: 0 }),
      done: [], holes: [],
    }));
    expect(r5.blocks).toHaveLength(7);
    for (const b of r5.blocks) expect(b.line || b.empty).toBeTruthy();
    expect(block(r5, 's0').line).toContain('2026-11-16 – 2026-11-22');
    expect(block(r5, 's0').line).toContain('7 天都没结账');
    expect(block(r5, 'stalled').empty).toContain('看不出');
    // 「都推进了」只能用在真结过账但确实没拖延的周
    expect(block(r5, 'done').empty).toContain('没有结账');
    // 结过账、一件都没做成：说「排了没做成」，不能说「没结账」
    expect(block(weekReport(base({ done: [] })), 'done').empty).toContain('没记到一件做成');
  });
});

describe('结论区顺序（PRD §4.5 块 2）', () => {
  const rows = [
    { rule_id: 'S3', headline: '习题 3 次都按时做完了', action_id: 'task.to_routine', severity: 'good' as const },
    { rule_id: 'S4', headline: '你说 40 分钟的事，平均做了 60 分钟', action_id: 'estimate.calib', severity: 'info' as const },
    { rule_id: 'S2', headline: '报名材料 排了 3 次，3 次没做成', action_id: 'task.split', severity: 'warn' as const },
  ];

  it('数据干净时坏消息在前', () => {
    expect(sortInsightsFor(rows, stat()).map(r => r.rule_id)).toEqual(['S2', 'S4', 'S3']);
  });

  it('还有没确认的就先给能拿分的（未知数越多越不该批评人）', () => {
    expect(sortInsightsFor(rows, stat({ unknown_cnt: 2 })).map(r => r.rule_id)).toEqual(['S3', 'S4', 'S2']);
  });

  it('记录可信度低于闸门 0 时也翻转，阈值与闸门 0 同一个数', () => {
    expect(sortInsightsFor(rows, stat({ record_trust: 0.59 })).map(r => r.rule_id)).toEqual(['S3', 'S4', 'S2']);
    expect(sortInsightsFor(rows, stat({ record_trust: 0.61 })).map(r => r.rule_id)[0]).toBe('S2');
  });

  it('同一句话只出一遍（同窗口重算不该叠两条）', () => {
    expect(sortInsightsFor([...rows, rows[2]], stat())).toHaveLength(3);
  });
});

describe('完成率给外行看的读法（11-24 :5190 印出过 117%）', () => {
  it('超过 1 就不是"率"：画到顶、印 100%+，不把 117 摆给人猜', () => {
    expect(pctLabel(1.17)).toBe('100%+');
    expect(pctLabel(0.62)).toBe('62%');
    expect(pctLabel(1)).toBe('100%');
    expect(pctLabel(0)).toBe('0%');
    expect(pctLabel(null)).toBe('没数');
  });

  it('平均也先封顶：一个超计划的周不该把八周平均抬高', () => {
    expect(capped(1.17)).toBe(1);
    expect(capped(-0.2)).toBe(0);
    expect(capped(null)).toBeNull();
    const xs = [0.35, 1.17].map(capped).filter((x): x is number => x != null);
    expect(Math.round(xs.reduce((s, x) => s + x, 0) / xs.length * 100)).toBe(68);
  });
});
