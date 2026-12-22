/**
 * M5 周报组装（PRD §4.5）：取数、按实体归类，交给 src/core/report.ts 的模板出块。
 * 0 token：周报不许调模型（PRD §8）。日/周/月桶按 §10 节律生成——「查看报告」按钮本身是用户手动重算。
 */
import type { DiffItem, MetricBucketRow, Scope } from '../types';
import type { DayCount, HourCell } from '../core/charts';
import { hourBuckets } from '../core/charts';
import type { WeekReportInput } from '../core/report';
import { sortInsightsFor, trendPoints, weekReport, type DoneRow, type HoleRow, type RepeatRow, type StalledRow, type WeekReport } from '../core/report';
import { s0Summary, type WindowStat } from '../core/detect';
import { completionRate, isBaselineLog } from '../core/reconcile';
import { addDays, addMonths, diffDays, isoFromParts, monthStart, parseHM, rangeDates, weekStart, weekdayOf } from '../core/date';
import { median } from '../core/normalize';
import { all, byIndex, get, getDb, put, weekStartsOnMonday } from './db';
import { materializeBucket, rangeReports, reportItems } from './diff';
import { aspectLabels, ensureAnalysis, silenceDetector, windowData, windowFor, type WindowData } from './insight';
import { periodScore, taskHistory, type ActivityRow, type DayActivity } from './reportActivity';

const DONE_BUCKETS = ['done', 'overrun', 'early'];
const LATE_BUCKETS = ['missed', 'partial', 'dropped'];

/** 分组只用得上这几列，抽出来才能让单测造样本（不必去拼一张完整的 DiffItem） */
export type WinRow = Pick<DiffItem, 'title' | 'bucket' | 'planned_min' | 'actual_min' | 'aspect_top' | 'task_id' | 'plan_slot_id' | 'outcome'> & { date: string };
interface Row extends DiffItem, WinRow { date: string }

export async function windowItems(start: string, end: string): Promise<Row[]> {
  const reports = await rangeReports(start, end);
  const out: Row[] = [];
  for (const r of reports) {
    if (!r.confirmed_at) continue;
    const { items, unplanned } = reportItems(r);
    for (const it of [...items, ...unplanned]) out.push({ ...it, date: r.date });
  }
  return out;
}

/** 计划块里的 outcome 在 items 里已经写进 bucket（unplanned 那批没有 plan_slot），推定完成要单独标出来 */
export function doneRowsOf(rows: WinRow[]): DoneRow[] {
  return rows
    .filter(r => r.task_id && DONE_BUCKETS.includes(r.bucket))
    .map(r => ({
      title: r.title, min: r.actual_min, date: r.date,
      // 「记得做了但没记录，事后确认做了」的推定行要带角标，不能和用户确认的 done 混为一谈（design §3.4）
      inferred: r.outcome === 'done_inferred',
    }))
    .sort((a, b) => b.min - a.min);
}

/**
 * 「这一类排得太多」（PRD §4.5 块 2 的第二信号，承接动作 task.list_aspect）：
 * 按顶层方面聚合，排了 ≥3 次、做成不到一半，才算。S2 抓的是具体一件事，这里抓的是一类事。
 */
export function repeatRowsOf(rows: WinRow[], labels: Map<string, string>): RepeatRow[] {
  const acc = new Map<string, RepeatRow>();
  for (const it of rows) {
    if (!it.task_id || !it.plan_slot_id || !it.aspect_top || it.bucket === 'excluded') continue;
    const key = it.aspect_top;
    const cur = acc.get(key) ?? { key, label: clipLabel(labels.get(key) ?? key), times: 0, done: 0, missed_min: 0, shift_count: 0, last_date: null, first_date: null };
    if (it.bucket === 'shifted') {
      cur.shift_count += 1;
      acc.set(key, cur);
      continue;
    }
    cur.times += 1;
    if (DONE_BUCKETS.includes(it.bucket)) cur.done += 1;
    if (LATE_BUCKETS.includes(it.bucket)) {
      cur.missed_min += Math.max(0, it.planned_min - it.actual_min);
    }
    if (!cur.first_date || it.date < cur.first_date) cur.first_date = it.date;
    if (!cur.last_date || it.date > cur.last_date) cur.last_date = it.date;
    acc.set(key, cur);
  }
  return [...acc.values()]
    .filter(r => r.times >= 3 && r.done * 2 <= r.times && r.missed_min > 0)
    .sort((a, b) => b.missed_min - a.missed_min);
}

const repeatRows = (rows: WinRow[]): Promise<RepeatRow[]> => aspectLabels().then(labels => repeatRowsOf(rows, labels));

/** 一行最多这么长：aspect label 与用户随手写的 note 都可能很长，主句撑破就不像人话 */
const clipLabel = (t: string): string => (t.length > 10 ? t.slice(0, 9) + '…' : t);

/** 黑洞榜：计划外实录按顶层方面聚合，取前三（PRD §4.5 块 3）；没归到方面的按实录文案成组 */
export function holeRowsOf(rows: WinRow[], labels: Map<string, string>): HoleRow[] {
  const acc = new Map<string, number>();
  for (const it of rows) {
    if (it.bucket !== 'unplanned') continue;
    const key = clipLabel(it.aspect_top ? labels.get(it.aspect_top) ?? it.aspect_top : it.title);
    acc.set(key, (acc.get(key) ?? 0) + it.actual_min);
  }
  return [...acc.entries()]
    .map(([label, min]) => ({ label, min }))
    .sort((a, b) => b.min - a.min);
}

const holeRows = (rows: WinRow[]): Promise<HoleRow[]> => aspectLabels().then(labels => holeRowsOf(rows, labels));

/** 同一件事连着 ≥3 天排了又都没做，且累计 ≥60 分钟：这是「拆段」建议唯一够格的形状（PRD §4.5 一句下周建议） */
export function repeatMissOf(rows: WinRow[]): { title: string; days: number; min: number } | null {
  const byTask = new Map<string, { title: string; days: Map<string, number> }>();
  for (const it of rows) {
    if (!it.task_id || !it.plan_slot_id || it.bucket !== 'missed') continue;
    const cur = byTask.get(it.task_id) ?? { title: it.title, days: new Map<string, number>() };
    cur.days.set(it.date, (cur.days.get(it.date) ?? 0) + it.planned_min);
    byTask.set(it.task_id, cur);
  }
  const runs: { title: string; days: number; min: number }[] = [];
  for (const task of byTask.values()) {
    let previous = '';
    let run = { title: task.title, days: 0, min: 0 };
    for (const [date, min] of [...task.days].sort(([a], [b]) => a.localeCompare(b))) {
      if (!previous || diffDays(previous, date) !== 1) {
        run = { title: task.title, days: 0, min: 0 };
        runs.push(run);
      }
      run.days++;
      run.min += min;
      previous = date;
    }
  }
  return runs.filter(run => run.days >= 3 && run.min >= 60).sort((a, b) => b.days - a.days || b.min - a.min)[0] ?? null;
}

export interface TrendPoint { start: string; rate: number | null; days: number; min: number }

/** 趋势带几格由档决定：日看 7 天、周看 8 周、月看 6 个月、年看 3 年——再多就没有可比性了 */
function seriesStarts(scope: Scope, cur: string): string[] {
  if (scope === 'day') return [6, 5, 4, 3, 2, 1, 0].map(k => addDays(cur, -k));
  if (scope === 'week') return [7, 6, 5, 4, 3, 2, 1, 0].map(k => addDays(cur, -7 * k));
  if (scope === 'month') return [5, 4, 3, 2, 1, 0].map(k => monthStart(addMonths(cur, -k)));
  const y = Number(cur.slice(0, 4));
  return [2, 1, 0].map(k => isoFromParts(y - k, 1, 1));
}

/** 趋势：只读物化过的同档桶，缺的那格留 null，报告页画成可见的空格而不是连一条假线 */
async function trendRows(scope: Scope, curStart: string): Promise<TrendPoint[]> {
  const rows: TrendPoint[] = [];
  for (const s of seriesStarts(scope, curStart)) {
    const b = (await materializeBucket(scope, s)).row;
    // 趋势带读的是件做成率：事情长短不影响它，两档之间才可比（11-26 口径）
    rows.push({ start: s, rate: b ? completionRate(b.item_planned_cnt, b.item_done_cnt, b.record_trust, !!b.completion_evidence) : null,
      days: !b ? 0 : scope === 'day' ? 1 : b.log_cnt, min: b?.planned_min ?? 0 });
  }
  return rows;
}

/**
 * 静默到期日 = 下周日（窗口周一 + 13 天）。
 * silentFor 判「until > 今天」，runWindow 判「until >= 窗口起点」：这条式子让两者在同一周里说同一句话。
 */
export const silenceHorizon = (windowStart: string, monday = true): string => addDays(weekStart(windowStart, monday), 13);

/**
 * 一天 / 一周 / 一月 / 一年的账，取数走同一套判据，只有窗口长度不同（用户 11-24：
 * 「不是这一周、近八周，应该是日、周、月、年，然后哪一日、周月年应该可供选择」）。
 */
export interface BuiltPeriod {
  scope: Scope;
  start: string;
  end: string;
  /** 顶部一句话（S0 的口径），四档都用得上 */
  summary: string;
  stat: WindowStat;
  window: WindowData;
  detailRows: Pick<WinRow, 'title' | 'date' | 'bucket' | 'planned_min' | 'actual_min'>[];
  rows: ActivityRow[];
  /** S0-S5 的库中行，已经过 sortInsightsFor */
  insights: { rule_id: string; headline: string; action_id: string; severity: 'info' | 'good' | 'warn' }[];
  done: DoneRow[];
  stalled: StalledRow[];
  repeats: RepeatRow[];
  holes: HoleRow[];
  ratio_median: number | null;
  /** 同档的趋势点（日→7 天、周→8 周、月→6 月、年→3 年），label 版交给 report.blocks 的 trend 块 */
  trend: TrendPoint[];
  repeatMiss: { title: string; days: number; min: number } | null;
  /** S5 静默 horizon：周档到上周末，其余档按住这一段 */
  silenced_until: string;
  /** 已结账的天数：报告页顶部「4/7 天已结账」就是它——算过但没点结账的那天不算 */
  settledDays: number;
  windowDays: number;
}

export interface BuiltWeekReport extends BuiltPeriod {
  report: WeekReport;
}

export interface WeekReportOptions {
  /** false = 只读 insight 缓存，不重跑探测器（「查看报告」按钮默认重算，非交互路径用它） */
  analyze?: boolean;
}

export async function buildWeekReport(ref: string, opts: WeekReportOptions = {}): Promise<BuiltWeekReport> {
  const p = await collectPeriod('week', ref, opts);
  const input: WeekReportInput = {
    week_start: p.start, week_end: p.end, stat: p.stat,
    done: p.done, stalled: p.stalled, repeats: p.repeats, holes: p.holes,
    ratio_median: p.ratio_median, trend: trendPoints(p.trend), summary: p.summary,
    repeatMiss: p.repeatMiss,
  };
  return { ...p, report: weekReport(input) };
}

/** 除「六块文字」之外的取数，四档共用：那段文字是照周写的，日/月/年用不上它 */
export async function collectPeriod(scope: Scope, ref: string, opts: WeekReportOptions = {}): Promise<BuiltPeriod> {
  const monday = await weekStartsOnMonday();
  const { start, end } = windowFor(scope, ref, undefined, monday);
  const data = await windowData(scope, start, end);
  const insightRows = opts.analyze === false
    ? (await all('insight')).filter(i => i.scope === scope && i.window_start === start)
    : (await ensureAnalysis(scope, start, undefined, monday)).rows;
  const stat = data.stat;
  const rows = await windowItems(start, end);
  const stalled = taskHistory(rows).map(s => ({
    title: s.title, shift_count: s.shifted, missed_min: s.missedMin, times: s.planned, done: s.done,
    last_date: s.rows.at(-1)?.date ?? null, first_date: s.rows[0]?.date ?? null,
  }));
  const repeats = await repeatRows(rows);
  const ratios = data.tasks.flatMap(t => t.ratios);
  // 周档按探测器那把尺子静默到「下周日」，其余档就按住这一段
  const silenced_until = scope === 'week' ? silenceHorizon(start, monday) : addDays(end, 7);
  const trendRaw = await trendRows(scope, start);
  return {
    scope, start, end,
    summary: s0Summary(data.input).line,
    settledDays: data.settled_days,
    windowDays: stat.days,
    stat,
    window: data,
    rows,
    detailRows: rows.filter(row => row.bucket === 'unknown' || row.bucket === 'unplanned')
      .sort((a, b) => b.date.localeCompare(a.date)),
    // 结论区顺序由 sortInsightsFor 决定（数据脏时先给能拿分的），落库仍按窗口排序
    insights: sortInsightsFor(insightRows.map(r => ({ rule_id: r.rule_id, headline: r.headline, action_id: r.action_id, severity: r.severity })), stat),
    done: doneRowsOf(rows),
    stalled,
    repeats,
    holes: await holeRows(rows),
    ratio_median: ratios.length >= 3 ? median(ratios) ?? null : null,
    trend: trendRaw,
    repeatMiss: repeatMissOf(rows),
    silenced_until,
  };
}

/**
 * 一键关闭这一类结论：把该 rule_id 的探测器静默到下周末。
 * 与 notify.ts 的 silenceReminder 成对——那条管「别再推给我」，这条管「别再算出来说烦人的话」。
 * 到期（silenced_until < 窗口起点）后 runWindow 会自己把它放出来，不需要谁记得恢复。
 */
export async function silenceWeekInsights(ruleId: string, ref: string, scope: Scope = 'week'): Promise<{ rule_id: string; silenced_until: string; ids: string[] }> {
  const monday = await weekStartsOnMonday();
  const { start, end } = windowFor(scope, ref, undefined, monday);
  const until = scope === 'week' ? silenceHorizon(start, monday) : addDays(end, 7);
  // 只标这一档的库行：把月窗口的行标成「已处理」是替用户做了他没做的评价
  const rows = (await all('insight')).filter(i => i.rule_id === ruleId && i.scope === scope && i.window_start === start);
  // 顺手标成已投递：这条已经被用户看过并让它闭嘴了，提醒层不该再推第二次
  for (const r of rows) await put('insight', { ...r, ack: r.ack ?? 'silenced', delivered_at: r.delivered_at ?? new Date().toISOString() });
  await silenceDetector(ruleId, until);
  return { rule_id: ruleId, silenced_until: until, ids: rows.map(r => r.id) };
}

/**
 * 周报「烦人的结论」一键静音：S1/S2/S4 这类批评性结论按住到下周，只留 S3 那句好消息。
 * 这是 PRD §4.5「提醒人不是评判人」的落地开关，也是 design §0「不做激励式设计」的妥协出口——
 * 用户自己选择少看坏消息，而不是产品偷偷把数改了。
 */
export async function silenceWorried(
  ref: string, opts: { includeS5?: boolean; scope?: Scope } = {},
): Promise<{ silenced: string[]; kept: string[]; until: string }> {
  const scope = opts.scope ?? 'week';
  const monday = await weekStartsOnMonday();
  const until = silenceHorizon(windowFor(scope, ref, undefined, monday).start, monday);
  const worried = ['S1', 'S2', 'S4'];
  const all_ids = ['S0', 'S1', 'S2', 'S3', 'S4', 'S5'];
  const silenced: string[] = [];
  for (const id of worried) {
    await silenceWeekInsights(id, ref, scope);
    silenced.push(id);
  }
  if (opts.includeS5) {
    await silenceDetector('S5', until);
    silenced.push('S5');
  }
  return { silenced, kept: all_ids.filter(x => !silenced.includes(x)), until };
}

/** 演示里完全没数据的那一周：报告六块必须齐全，每块一句「这周没记够」，不许留白 */
export const EMPTY_WEEK = '2026-07-27';
export const week48 = (): Promise<BuiltWeekReport> => buildWeekReport(EMPTY_WEEK);

/** 报告页 grid：日/周桶直读，月与学期 P1 只做「已结账天数」一行 */
export async function bucketRow(scope: Scope, bucketStart: string): Promise<MetricBucketRow | null> {
  return (await get('metric_bucket', [scope, bucketStart])) ?? null;
}

/** 报告页标题那一行：「11/16 – 11/22」 */
export const weekRangeLabel = (start: string, end: string): string => start.slice(5).replace('-', '/') + ' – ' + end.slice(5).replace('-', '/');

/**
 * 两张图的取数（用户反馈④′「文字太多、缺直观图表」）。
 * · 双柱读的是**日桶**：没结账的那天两个都是 0，图上就是一根空柱——这比补一个数是诚实的；
 * · 时段热力只吃有起止的实录；跨午夜的那格只画到当天 23 点（画布按天分格，不跨天）。
 */
export async function chartWindow(start: string, end: string, includeHeat = true): Promise<{ counts: DayCount[]; days: DayActivity[]; cells: HourCell[] }> {
  const dates = rangeDates(start, end);
  const reports = new Map((await rangeReports(start, end)).filter(report => report.confirmed_at).map(report => [report.date, report]));
  // 件数从当天的报告条目里数：老报告没有 item_* 列也能数，不拿分钟折算
  const includedLogs = new Set<string>();
  const days = dates.map(d => {
    const report = reports.get(d);
    const snapshot = report ? reportItems(report) : null;
    const items = snapshot ? snapshot.items.filter(it => it.work && it.bucket !== 'excluded') : [];
    for (const item of [...(snapshot?.items ?? []), ...(snapshot?.unplanned ?? [])]) {
      for (const id of item.log_ids) includedLogs.add(id);
    }
    return {
      date: d, settled: !!snapshot,
      plan: snapshot?.metrics.item_planned_cnt ?? items.length,
      done: snapshot?.metrics.item_done_cnt ?? items.filter(it => DONE_BUCKETS.includes(it.bucket)).length,
      unknown: items.filter(it => it.bucket === 'unknown').length,
    };
  });
  const [windowLogs, routines] = includeHeat && reports.size
    ? await Promise.all([byIndex('log_entry', 'by_date', IDBKeyRange.bound(start, end)), all('routine')])
    : [[], []];
  const categories = Object.fromEntries(routines.map(routine => [routine.id, routine.category]));
  const logs = windowLogs.filter(log => log.start_time && log.end_time
    && (includedLogs.has(log.id) || (reports.has(log.date) && isBaselineLog(log, categories))));
  const cells = hourBuckets(logs.flatMap(l => {
    const start = parseHM(l.start_time!);
    const clockEnd = parseHM(l.end_time!);
    const end = clockEnd === start ? start + Math.min(l.minutes, 1440) : clockEnd < start ? clockEnd + 1440 : clockEnd;
    const spans = [{ start, end: Math.min(end, 1440), minutes: end - start }];
    if (end > 1440) spans.push({ start: 0, end: end - 1440, minutes: end - 1440 });
    return spans;
  }));
  const counts = days.map(day => ({ label: day.date.slice(5), wd: weekdayOf(day.date), plan: day.plan, done: day.done }));
  return { counts, days, cells };
}

export async function comparePeriods(scope: Scope, start: string, end: string, book: string) {
  const previousStart = scope === 'year' ? isoFromParts(Number(start.slice(0, 4)) - 1, 1, 1)
    : scope === 'month' ? addMonths(start, -1) : addDays(start, scope === 'week' ? -7 : -1);
  const previousEnd = addDays(start, -1);
  const partial = end > book;
  const elapsed = partial ? Math.min(diffDays(start, book), diffDays(previousStart, previousEnd)) : diffDays(start, end);
  const counterEnd = partial ? addDays(previousStart, elapsed) : previousEnd;
  return {
    partial,
    previousStart, previousEnd: counterEnd,
    current: await periodScore(start, partial ? addDays(start, elapsed) : end),
    previous: await periodScore(previousStart, counterEnd),
  };
}

export async function reportYears(book: string): Promise<string[]> {
  const newest = Number(book.slice(0, 4));
  const db = await getDb();
  const [reports, constraints] = await Promise.all([db.getAllKeys('diff_report'), db.getAll('long_constraint')]);
  const stored = reports.filter(key => typeof key === 'string').map(key => key.slice(0, 4));
  for (const rule of constraints) {
    stored.push(rule.start_date.slice(0, 4));
    if (rule.end_date) stored.push(rule.end_date.slice(0, 4));
  }
  return [...new Set([...Array.from({ length: 5 }, (_, index) => String(newest - index)), ...stored])]
    .filter(year => /^\d{4}$/.test(year) && Number(year) <= newest).sort((a, b) => b.localeCompare(a));
}

export function periodColumns(scope: Scope, days: readonly DayActivity[], monday = true): DayCount[] {
  const groups = new Map<string, DayCount>();
  for (const day of days) {
    const key = scope === 'month' ? weekStart(day.date, monday) : scope === 'year' ? monthStart(day.date) : day.date;
    const label = scope === 'year' ? Number(day.date.slice(5, 7)) + '月' : day.date.slice(5).replace('-', '/');
    const column = groups.get(key) ?? { label, from: day.date, to: day.date, plan: 0, done: 0, settled: 0 };
    if (scope === 'week') column.wd = weekdayOf(day.date);
    column.to = day.date;
    column.plan += day.plan;
    column.done += day.done;
    column.settled = (column.settled ?? 0) + Number(day.settled);
    groups.set(key, column);
  }
  return [...groups.values()];
}
