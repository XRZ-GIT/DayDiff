import { beforeAll, describe, expect, it } from 'vitest';
import { DEMO_START, DEMO_TODAY, seedDemo } from './demo';
import { all, clearAll, get, put } from './db';
import { addDays, monthStart, weekStart, yearStart } from '../core/date';
import { previewDay, readDayReport, reportItems, ruleOutcome, settleDay } from './diff';
import { commitQuickLog } from './day';
import { planNewTask, planTask } from './task';
import { saveRoutine } from './routine';
import { JARGON } from '../core/detect';
import { detectorFlags, ensureAnalysis, listDetectors, silentFor, wakeDetector } from './insight';
import {
  buildWeekReport, collectPeriod, doneRowsOf, holeRowsOf, repeatMissOf, repeatRowsOf, silenceHorizon,
  silenceWeekInsights, silenceWorried, week48, type WinRow,
} from './report';
import { chartWindow, comparePeriods, periodColumns, windowItems } from './report';
import { loadReportActivity, reviewChoices, saveActivityGroup, taskHistory } from './reportActivity';
import { windowFor } from './insight';
import { seedFresh, unsettleRange } from './testutil';

const START = addDays(weekStart(DEMO_TODAY), -7);   // 2026-11-16：上一个完整周，七天都结过账
const Y = addDays(DEMO_TODAY, -1);                  // 昨天：种子把 5 条待判格留在这一天
const EMPTY_WEEK = '2026-07-27';                    // 暑假里的一整周：一天都没记过

async function setup() {
  await seedFresh();
  // 种子把 300 天都结了账，「记不够」的空格只能自己退出来：留白是造出来的场景，不是种子的顺序
  await unsettleRange(DEMO_START, '2026-10-31');
}

beforeAll(setup);

describe('报告的事务识别与期间统计', () => {
  it('跨午夜完整累计，未结账保留独立状态，分期柱按周或月合计', async () => {
    const date = '2027-01-20';
    await commitQuickLog({ date, text: '跨午夜对稿', start_min: 1320, end_min: 60, minutes: 180, task_id: null });
    await settleDay(date, { confirm: true });
    const chart = await chartWindow(date, addDays(date, 1));
    expect([chart.cells[22].min, chart.cells[23].min, chart.cells[0].min]).toEqual([60, 60, 60]);
    expect(chart.days.map(day => day.settled)).toEqual([true, false]);
    expect(periodColumns('month', chart.days)).toHaveLength(1);
    expect(periodColumns('year', chart.days)[0]).toMatchObject({ label: '1月', settled: 1, from: date, to: addDays(date, 1) });
  });

  it('有计划的同一事务分段合并，近几周的周期候选和同类确认独立', async () => {
    const title = '核对第四版清单';
    const first = '2027-02-03';
    const dates = [first, addDays(first, 7), addDays(first, 14)];
    for (const [index, date] of dates.entries()) {
      const task = index ? await planTask('periodic-check', date, { minutes: 30 })
        : await planNewTask({ id: 'periodic-check', title }, date, { minutes: 30 });
      expect(task.ok).toBe(true);
      for (let part = 0; part < 2; part++) {
        await commitQuickLog({ date, text: title, task_id: 'periodic-check', start_min: null, end_min: null, minutes: 25 });
      }
      await settleDay(date, { confirm: true });
    }
    const day = dates[2];
    const revert = await saveActivityGroup([title], '图稿核对');
    const fullRows = await windowItems(first, day);
    const full = await loadReportActivity(fullRows, first, day, dates);
    const pattern = full.patterns.find(item => item.title === title);
    expect(pattern).toMatchObject({ rhythm: 'periodic', days: 3, occurrences: 3, minutes: 150, typical: 50 });
    expect(full.groups.find(group => group.label === '图稿核对')).toMatchObject({ plannedMin: 90, actualMin: 150 });
    expect(reviewChoices(full.patterns, full.history).find(choice => choice.draft?.title === title)?.draft?.minutes).toBe(50);
    const daily = await loadReportActivity(await windowItems(day, day), day, day, [day]);
    expect(daily.patterns.find(item => item.title === title)).toMatchObject({ days: 1, cycle: { everyWeeks: 1, lastDate: day } });
    await revert();
    expect((await loadReportActivity(fullRows, first, day, dates)).groupNames.has(title)).toBe(false);
  });

  it('未完成汇总从所选期间的计划重算，比较截至上期同一天', async () => {
    const date = '2027-03-02';
    const id = 'period-counts';
    const first = await planNewTask({ title: '核对票据', id }, date);
    const next = await planTask(id, addDays(date, 1));
    await ruleOutcome({ plan_slot_id: first.slot!.id, date, task_id: id, state: 'missed' });
    await ruleOutcome({ plan_slot_id: next.slot!.id, date: addDays(date, 1), task_id: id, state: 'done' });
    await settleDay(date, { confirm: true });
    await settleDay(addDays(date, 1), { confirm: true });
    expect(taskHistory(await windowItems(date, addDays(date, 1))).find(item => item.title === '核对票据'))
      .toMatchObject({ planned: 2, done: 1, missed: 1, shifted: 0 });
    expect(await comparePeriods('week', '2027-03-01', '2027-03-07', date))
      .toMatchObject({ partial: true, previousStart: '2027-02-22', previousEnd: '2027-02-23', current: { days: 2, settled: 1 } });
  });

  it('复盘只为尚未结清的顺延提议排期，历史报告也识别后来的完成判定', async () => {
    const title = '退还借用的仪器';
    const id = 'review-resolved';
    const start = '2027-04-01';
    const second = addDays(start, 1);
    const finished = addDays(start, 2);
    await planNewTask({ title, id }, start);
    await planTask(id, second);
    for (const date of [start, second]) {
      const { report } = await settleDay(date, { confirm: true });
      const { items } = reportItems(report);
      await put('diff_report', { ...report, items_json: JSON.stringify(items.map(item => item.task_id === id
        ? { ...item, bucket: 'shifted', outcome: 'missed' } : item)) });
    }
    const rows = await windowItems(start, second);
    expect(reviewChoices([], taskHistory(rows)).find(choice => choice.draft.title === title)?.rows).toHaveLength(2);
    const next = (await planTask(id, finished)).slot!;
    await ruleOutcome({ plan_slot_id: next.id, date: finished, task_id: id, state: 'done' });
    const earlierReport = await loadReportActivity(rows, start, second, [start, second], finished);
    expect(earlierReport.history.find(item => item.title === title)?.shifted).toBe(2);
    expect(earlierReport.reviews.some(choice => choice.draft.title === title)).toBe(false);
    await settleDay(finished, { confirm: true });
    const finishedRows = (await windowItems(start, finished)).filter(row => row.task_id === id);
    expect(reviewChoices([], taskHistory([...finishedRows].reverse()))).toEqual([]);
    const renewed = finishedRows.filter(row => row.bucket === 'shifted')
      .map((row, index) => ({ ...row, date: addDays(finished, index + 1) }));
    expect(reviewChoices([], taskHistory([...finishedRows, ...renewed]))[0]?.rows).toEqual(renewed);
  });

  it('周期报告区分按期有实录、改期、停开与待确认', async () => {
    const start = '2027-01-06';
    const end = '2027-01-27';
    const title = '例行开放值班';
    const now = new Date().toISOString();
    const routine = await saveRoutine({
      id: 'activity-routine', title, category: 'shift', location: null, weekdays: [3], week_parity: 'all',
      rrule: null, start_time: '10:00', end_time: '11:00', start_date: start, end_date: end,
      cancel_dates: ['2027-01-13'], move_dates: { '2027-01-20': '2027-01-21' }, overrides: {},
      color: null, locked: 0, preset_id: null, source: 'manual', external_id: null, archived_at: null,
      created_at: now, updated_at: now,
    });
    const settled = [start, '2027-01-21'];
    for (const date of settled) {
      const entry = await commitQuickLog({ date, text: title, task_id: null, start_min: 600, end_min: 660, minutes: 60 });
      await put('log_entry', { ...entry.log, routine_id: routine.id });
      await settleDay(date, { confirm: true });
    }
    const activity = await loadReportActivity(await windowItems(start, end), start, end, settled);
    expect(activity.recurring.find(row => row.title === title))
      .toMatchObject({ expected: 3, recorded: 2, onTime: 1, moved: 1, cancelled: 1, pending: 1 });
  });
});

/**
 * 用户 11-24：「不是这一周、近八周，应该是日、周、月、年，然后哪一日、周、月、年应该可供选择」。
 * 页面那四个按钮换的是 scope，判据必须跟着换——这一组钉的是四档取到的是同一本账，
 * 而不是各算各的（月包含周、周包含日，数字必须按这个方向单调）。
 */
describe('四档取数（collectPeriod）', () => {
  beforeAll(setup);

  it('每档落到自己的窗口', () => {
    expect(windowFor('day', DEMO_TODAY)).toEqual({ start: DEMO_TODAY, end: DEMO_TODAY });
    expect(windowFor('month', '2026-11-24')).toEqual({ start: '2026-11-01', end: '2026-11-30' });
    expect(windowFor('year', '2026-11-24').start).toBe('2026-01-01');
  });

  it('日档的数就是那天日报告的数，不重新匹配一遍', async () => {
    const day = await collectPeriod('day', Y);
    const rep = await readDayReport(Y);
    const m = rep ? JSON.parse(rep.metrics_json) : null;
    expect(day.stat.planned_min).toBe(m?.planned_min ?? 0);
    expect(day.stat.done_min).toBe(m?.done_min ?? 0);
    expect(day.windowDays).toBe(1);
  });

  it('日 ⊆ 周 ⊆ 月 ⊆ 年：同一本账按窗口单调，谁也不是另算一份', async () => {
    const d = (await collectPeriod('day', Y)).stat;
    const w = (await buildWeekReport(weekStart(Y))).stat;
    const mo = (await collectPeriod('month', monthStart(Y))).stat;
    const y = (await collectPeriod('year', yearStart(Y))).stat;
    expect(d.planned_min).toBeLessThanOrEqual(w.planned_min);
    expect(w.done_min).toBeLessThanOrEqual(mo.done_min);
    expect(mo.planned_min).toBeLessThanOrEqual(y.planned_min);
    expect(y.done_min).toBeGreaterThanOrEqual(mo.done_min);
  });

  it('趋势格数由档决定：7 天 / 8 周 / 6 月 / 3 年', async () => {
    const n = async (s: 'day' | 'week' | 'month' | 'year', ref: string) => (await collectPeriod(s, ref)).trend.length;
    expect(await n('day', Y)).toBe(7);
    expect(await n('week', weekStart(Y))).toBe(8);
    expect(await n('month', monthStart(Y))).toBe(6);
    expect(await n('year', yearStart(Y))).toBe(3);
  });

  it('暑假那种一天没记的月份：数全 0、结账 0 天，不拿空白补一个形状', async () => {
    const p = await collectPeriod('month', '2026-07-01');
    expect([p.stat.planned_min, p.stat.done_min, p.settledDays, p.insights.length]).toEqual([0, 0, 0, 0]);
    expect(p.windowDays).toBe(31);
  });
});

/** 把七块的所有文案摊平，好做「不许出现 X」这种全局判据 */
const allText = (r: Awaited<ReturnType<typeof buildWeekReport>>): string =>
  r.report.blocks
    .map(b => [b.label, b.line, b.empty ?? '', ...b.rows.map(x => [x.title, x.text, x.flag ?? ''].join(' '))].join(' '))
    .join('\n');

describe('周报的七个块（真种子 2026-11-16 那一周）', () => {
  it('七块齐全，窗口就是那一周', async () => {
    const r = await buildWeekReport(START);
    expect(r.report.blocks.map(b => b.id)).toEqual(['s0', 'done', 'stalled', 'hole', 'calib', 'trend', 'advice']);
    expect([r.report.week_start, r.report.week_end]).toEqual([START, addDays(START, 6)]);
    expect([r.settledDays, r.windowDays]).toEqual([7, 7]);
  });

  it('总览报本周汇总数，完成率封顶 100%', async () => {
    const r = await buildWeekReport(START);
    expect(r.report.blocks[0].line).toContain('本周');
    // 11-24 口径变更（用户拍板「日常没记＝没做、别拦结论」）：自主日常进计划分母，
    // 这一周不再是「240 排了 / 280 做了 / 45 没做成」，而是 835 排了 / 280 做了 / 505 没做——
    // 底图（上课、通勤）仍然不进分母，涨出来的 595 分钟全是晚自习、健身、给家里打电话。
    expect([r.stat.planned_min, r.stat.done_min, r.stat.missed_min]).toEqual([835, 280, 505]);
    expect(Math.round((r.stat.adherence ?? 0) * 100)).toBe(40);   // 分钟比仍留着给估时用，它不再当完成度
    expect(Math.round((r.stat.record_trust ?? 0) * 100)).toBe(100);   // 可信度只看自己临时排的事，日常不进它
  });

  it('做完的清单只列六件，主句报总数；没做成的那两件不许出现', async () => {
    const r = await buildWeekReport(START);
    const done = r.report.blocks[1];
    expect(done.rows).toHaveLength(6);
    expect(done.line).toContain('做成 6 件');
    expect(r.stat.done_cnt).toBeGreaterThanOrEqual(6);
    expect(r.done.every(d => !d.inferred)).toBe(true);
    expect(r.done.every(d => d.min >= 40)).toBe(true);
    const titles = done.rows.map(x => x.title);
    expect(titles).toContain('数据结构第七章习题');
    expect(titles.filter(t => t === '考研英语单词（阅读词表）')).toHaveLength(5);
    expect(titles).not.toContain('竞赛报名材料');
    expect(titles).not.toContain('找导师聊科研方向');
  });

  it('拖延榜：S2 在周窗口不命中，窗口内真没做成那一件照样上榜', async () => {
    const r = await buildWeekReport(START);
    // S2 判据是「同一周排了 ≥3 次」，本种子的三次排期分属两周 → 周窗口没有 S2，月窗口才有
    expect(r.insights.some(i => i.rule_id === 'S2')).toBe(false);
    expect(r.stalled).toEqual([
      { title: '找导师聊科研方向', shift_count: 0, missed_min: 45, times: 1, done: 0, last_date: '2026-11-18', first_date: '2026-11-18' },
    ]);
    expect(r.report.blocks[2].rows.map(x => x.title)).toEqual(['找导师聊科研方向']);
    expect(r.report.blocks[2].line).toContain('共列出 1 项');
    expect(r.repeats).toEqual([]);
  });

  it('黑洞榜按时长排前三，且与窗口的计划外总额对得上', async () => {
    const r = await buildWeekReport(START);
    expect(r.holes.map(h => h.min)).toEqual([210, 30, 30]);
    expect(r.holes[0].label).toBe('帮室友搬宿舍，一整…');
    expect(r.holes.reduce((s, h) => s + h.min, 0)).toBe(r.stat.unplanned_min);
    expect(r.report.blocks[3].line).toContain('计划外 4h30m');
    expect(r.report.blocks[3].rows[0].text).toBe('3h30m');
  });

  it('估时块把比值换成「40 分钟的事做了多少分钟」', async () => {
    const r = await buildWeekReport(START);
    expect(r.ratio_median).toBeCloseTo(1.5, 5);
    expect(r.report.blocks[4].line).toContain('40 分钟的事平均做了 60 分钟');
  });

  it('趋势块八周齐全：读件做成率，记不够的周留成看得见的空格', async () => {
    const r = await buildWeekReport(START);
    expect(r.trend).toHaveLength(8);
    expect(r.trend[7].start).toBe(START);
    expect(r.trend.slice(0, 4).every(t => t.rate === null)).toBe(true);
    expect(r.trend[4]).toMatchObject({ start: '2026-10-26', days: 1, rate: null });
    // 三周有数：11-02 / 11-09 / 11-16
    expect(r.trend.filter(t => t.rate !== null)).toHaveLength(3);
    const rows = r.report.blocks[5].rows;
    expect(rows).toHaveLength(8);
    expect(rows[4].text).toBe('没记够');
    expect(rows[5].text).toBe('33%（7 天）');
    expect(rows[7].text).toBe('46%（7 天）');    // 13 件里做成 6 件：趋势带读件做成率（11-26 口径），天生 ≤ 100%    // 趋势带读件做成率（11-26 口径）：天生 ≤ 100%，不再需要封顶
  });

  it('一句下周建议命中第④条：①②③ 在这一周都不成立', async () => {
    const r = await buildWeekReport(START);
    expect(r.stat.unknown_cnt).toBe(0);
    expect(r.repeatMiss).toBeNull();
    expect(r.repeats).toEqual([]);
    expect(r.report.advice_action).toBe('estimate.calib');
    expect(r.report.advice).toContain('60 分钟');
    expect(r.report.blocks[6].line).toBe(r.report.advice);
  });

  it('全文不许出现「跳过」，也不许出现闸门 6 的术语', async () => {
    const r = await buildWeekReport(START);
    const text = allText(r);
    expect(text).not.toContain('跳过');
    for (const w of JARGON) expect(text).not.toContain(w);
    expect(text).toContain('没记够');
  });

  it('同一周重开：结论不重写，缓存直接命中', async () => {
    const first = await buildWeekReport(START);
    const before = await all('insight');
    const second = await buildWeekReport(START);
    expect(second.report).toEqual(first.report);
    const weekRows = before.filter(i => i.scope === 'week' && i.window_start === START);
    expect(weekRows).toHaveLength(1);
    // 0 token：周报一个字都不许调模型（PRD §8）
    expect(weekRows.every(i => i.tokens_in === 0 && i.tokens_out === 0 && i.narrative_src === 'template')).toBe(true);
    expect(second.stat.record_trust).toBe(first.stat.record_trust);
    const after = await all('insight');
    expect(after.filter(i => i.scope === 'week' && i.window_start === START)).toHaveLength(1);
    expect((await get('analysis_state', 'week'))?.analyzed_through).toBe(addDays(START, 6));
  });

  it('没结账的日子不进分析：今天算得出待判，周报里一条都不参与', async () => {
    await settleDay(DEMO_TODAY, { confirm: false });   // 算过但没确认：照样不进分母
    const live = await previewDay(Y);                   // 待判那几格在昨天
    // 昨天 5 个松散格里 2 个已被种子的用户裁定结掉（1 做了 + 1 不计入）；
    // 剩 3 格待判：2 格压根没记，1 格只记了 20 分钟（时间对得上但覆盖率不到七成，低置信不敢定案）
    expect(live.items.filter(i => i.bucket === 'unknown')).toHaveLength(3);
    const today = await buildWeekReport(DEMO_TODAY);   // 今天所在的周把昨天含进来了
    // 今天所在的周从 11-23 起，只有昨天结过账
    expect([today.settledDays, today.windowDays]).toEqual([1, 7]);
    expect(today.stat.unknown_cnt).toBe(3);
    // 数据不够 → S0 的冷启话，而不是随便挑一条结论印上去
    expect(today.report.blocks[0].line).toContain('再记');
    expect(today.insights.filter(i => ['S1', 'S2', 'S4'].includes(i.rule_id))).toEqual([]);
  });
});

describe('纯分组函数（种子造不出的形状在这里补）', () => {
  const labels = new Map([['study', '学习'], ['admin', '事务']]);
  const row = (over: Partial<WinRow> = {}): WinRow => ({
    date: '2026-11-17', title: '事', bucket: 'done', planned_min: 40, actual_min: 40,
    aspect_top: 'study', task_id: 't1', plan_slot_id: 'p1', outcome: 'done', ...over,
  });
  const late3: WinRow[] = ['2026-11-17', '2026-11-18', '2026-11-19']
    .map(date => row({ bucket: 'missed', outcome: 'missed', date, actual_min: 0 }));
  const moved = row({ bucket: 'shifted', outcome: 'shifted', date: '2026-11-21', actual_min: 0 });

  it('同一类排了 ≥3 次、做成不到一半才上榜', () => {
    const hit = repeatRowsOf([...late3, row({ date: '2026-11-20' }), moved], labels);
    expect(hit).toHaveLength(1);
    expect(hit[0]).toMatchObject({ key: 'study', label: '学习', times: 4, done: 1, missed_min: 120, shift_count: 1 });
    expect([hit[0].first_date, hit[0].last_date]).toEqual(['2026-11-17', '2026-11-20']);
  });

  it('做成过半的不算「排太多」，全做成的也不算', () => {
    const mostly = [row({ bucket: 'missed' }), row({ bucket: 'done', date: '2026-11-18' }), row({ bucket: 'done', date: '2026-11-19' }), row({ bucket: 'done', date: '2026-11-20' })];
    expect(repeatRowsOf(mostly, labels)).toEqual([]);
    expect(repeatRowsOf(late3.map(r => ({ ...r, aspect_top: 'admin' })), labels)).toMatchObject([{ key: 'admin', label: '事务', times: 3, done: 0 }]);
  });

  it('底图格、没归类的事务不参与这一判断', () => {
    expect(repeatRowsOf([row({ plan_slot_id: null }), row({ plan_slot_id: null, date: '2026-11-18' }), row({ plan_slot_id: null, date: '2026-11-19' })], labels)).toEqual([]);
    expect(repeatRowsOf([row({ aspect_top: null }), row({ aspect_top: null, date: '2026-11-18' }), row({ aspect_top: null, date: '2026-11-19' })], labels)).toEqual([]);
  });

  it('这次不算的记录不会凑出同类计划过多的建议', () => {
    expect(repeatRowsOf([row({ bucket: 'missed' }), row(), row({ bucket: 'excluded' })], labels)).toEqual([]);
  });

  it('aspect 名取不到就退回 id，note 太长剪进主句', () => {
    const holes = holeRowsOf([
      row({ bucket: 'unplanned', aspect_top: 'unknown_top', actual_min: 30, task_id: 't9' }),
      row({ bucket: 'unplanned', aspect_top: null, title: '帮室友搬宿舍，一整个下午没了', actual_min: 210, task_id: null }),
    ], new Map());
    expect(holes.map(h => h.label)).toEqual(['帮室友搬宿舍，一整…', 'unknown_t…']);
    expect(holes[0].label).toHaveLength(10);
    expect(holes[0].min).toBe(210);
  });

  it('推定完成的行带 inferred，用户记过的不带', () => {
    const done = doneRowsOf([row({ outcome: 'done_inferred' }), row({ outcome: 'done', date: '2026-11-18' }), row({ bucket: 'missed' })]);
    expect(done.map(d => d.inferred)).toEqual([true, false]);
    expect(done).toHaveLength(2);
  });

  it('拆段候选：连着 ≥3 天没做成且累计 ≥60 分钟才算', () => {
    expect(repeatMissOf(late3)).toEqual({ title: '事', days: 3, min: 120 });
    expect(repeatMissOf(late3.map(r => ({ ...r, planned_min: 15 })))).toBeNull();
    expect(repeatMissOf(late3.slice(0, 2))).toBeNull();
    const normalShift = { ...moved, date: late3[2].date };
    expect(repeatMissOf([...late3.slice(0, 2), normalShift])).toBeNull();
    expect(repeatRowsOf([...late3.slice(0, 2), normalShift], labels)).toEqual([]);
    // 同一天的两块不算连着两天
    expect(repeatMissOf([row(), row({ plan_slot_id: 'p2' }), row({ bucket: 'missed', date: '2026-11-18' })])).toBeNull();
  });
});

describe('没数据的地方要如实留白', () => {
  it('暑假那一周：七块都有话说，没有一块靠别的话填上', async () => {
    const r = await week48();
    expect(r.report.blocks).toHaveLength(7);
    for (const b of r.report.blocks) expect(b.line || b.empty || b.rows.length).toBeTruthy();
    expect(r.report.blocks[0].line).toContain(EMPTY_WEEK);
    expect(r.report.blocks[0].line).toContain('7 天都没结账');
    expect([r.settledDays, r.stat.days_with_log, r.stat.planned_min]).toEqual([0, 0, 0]);
    expect([r.done, r.stalled, r.holes, r.repeats]).toEqual([[], [], [], []]);
    expect(r.ratio_median).toBeNull();
    expect(r.repeatMiss).toBeNull();
    expect(r.trend.every(t => t.rate === null)).toBe(true);
    expect(r.report.blocks[5].rows.every(x => x.text === '没记够')).toBe(true);
    // 没数据时不许批评人：拖延块只说「看不出来」，建议块不许甩锅给用户
    expect(r.report.blocks[2].empty).toContain('看不出');
    expect(r.report.blocks[1].empty).toContain('没有结账');
    expect(r.report.advice).toContain('没有需要改的口径');
    expect(r.insights).toEqual([]);
  });

  it('完全没结账的一周：报告算得出块，但一条结论都不落库', async () => {
    await clearAll();
    await seedDemo(true);
    await unsettleRange(DEMO_START, DEMO_TODAY);   // 种子自带结账，要「一周都没结」得自己退回去
    const d = '2026-11-21';
    expect(await readDayReport(d)).toBeUndefined();
    const live = await previewDay(d);
    expect(live.items.filter(i => i.plan_slot_id)).not.toHaveLength(0);
    const r = await buildWeekReport(d);
    expect(r.report.blocks[0].line).toContain('都没结账');
    expect((await all('insight')).every(i => i.tokens_in === 0)).toBe(true);
  });
});

describe('结论的静音（PRD §4.5「提醒人不是评判人」的出口）', () => {
  beforeAll(setup);

  it('S4 静音到下周结束，第二天自己回来；库里那条标成已处理', async () => {
    await buildWeekReport(START);
    const res = await silenceWeekInsights('S4', START);
    const until = silenceHorizon(START);
    expect(until).toBe('2026-11-29');
    // 这一周的 S4 库行确实被点名了（不是「静默了一个不存在的东西」）
    expect(res.ids).toHaveLength(1);
    expect(await silentFor(DEMO_TODAY)).toEqual({ S4: until });
    expect(await silentFor(until)).toEqual({ S4: until });
    expect(await silentFor(addDays(until, 1))).toEqual({});
    expect((await detectorFlags()).silenced_until.S4).toBe(until);
    const s4 = (await all('insight')).find(i => i.id === res.ids[0]);
    expect(s4?.ack).toBe('silenced');
    expect(s4?.delivered_at).toBeTruthy();
  });

  it('静音一条周窗口没命中的规则：库里没行可标，但探测器照样按住', async () => {
    const res = await silenceWeekInsights('S2', START);
    expect(res.ids).toEqual([]);
    expect(await silentFor(DEMO_TODAY)).toHaveProperty('S2');
  });

  it('恢复静默：登记行还在，只是不再静默', async () => {
    expect(await silentFor(DEMO_TODAY)).toHaveProperty('S2');
    await wakeDetector('S2');
    expect(await silentFor(DEMO_TODAY)).not.toHaveProperty('S2');
    const s2 = (await listDetectors()).find(d => d.id === 'S2')!;
    expect([s2.silenced_until, s2.enabled]).toEqual([null, 1]);
  });

  it('「本周结论」静音 S1/S2/S4，好消息与断记提醒不动', async () => {
    const s = await silenceWorried(START);
    expect(s.silenced).toEqual(['S1', 'S2', 'S4']);
    expect(s.kept).toEqual(['S0', 'S3', 'S5']);
    expect(s.until).toBe(silenceHorizon(START));
    expect(Object.keys(await silentFor(DEMO_TODAY)).sort()).toEqual(['S1', 'S2', 'S4']);
  });

  it('带 S5 一起静音时，S5 也只按到同一天', async () => {
    const s = await silenceWorried(START, { includeS5: true });
    expect(s.silenced).toEqual(['S1', 'S2', 'S4', 'S5']);
    const silent = await silentFor(DEMO_TODAY);
    expect(silent.S5).toBe(silenceHorizon(START));
    expect(await silentFor(addDays(silenceHorizon(START), 1))).toEqual({});
  });

  it('静音只交代本周的库行，月窗口那条不许被替用户打过勾', async () => {
    // 上一组用例把 S1/S2/S4 按住了，这里先解开：否则月窗口「没有 S2」是静默的结果，不是判据的结果
    await Promise.all(['S1', 'S2', 'S4'].map(wakeDetector));
    const month = await ensureAnalysis('month', '2026-11-01');
    expect(month.rows.some(r => r.rule_id === 'S2')).toBe(true);
    await silenceWeekInsights('S4', START);
    const rows = await all('insight');
    const wk = rows.filter(i => i.rule_id === 'S4' && i.scope === 'week');
    const mo = rows.filter(i => i.rule_id === 'S4' && i.scope === 'month');
    expect(wk.length).toBeGreaterThan(0);
    expect(wk.every(i => i.ack === 'silenced' && i.delivered_at)).toBe(true);
    expect(mo.every(i => i.ack === null)).toBe(true);
  });
});
