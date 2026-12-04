// M5 周报的规则版叙述（PRD §4.5）：六块内容 + 一句下周建议，全部模板句，0 token。
// 结论本身来自 src/core/detect.ts；这里只把数摊成人话，并遵守「提醒人不是评判人」（design §0）。
import type { WindowStat } from './detect';
import { formatDuration, round } from './date';

export const EST_ANCHOR = 40;
/** 排序方向翻转的门槛：与闸门 0 同一个数，否则「先说好消息」会和「数据不够别下判断」打架 */
const TRUST_FOR_POSITIVE = 0.6;

export interface DoneRow { title: string; min: number; date: string; inferred: boolean }
export interface StalledRow { title: string; shift_count: number; missed_min: number; times: number; last_date: string | null; first_date: string | null; done?: number }
/** 同一件事（同 entity）在本周的排期汇总：S2 判据（done_cnt=0）够不上，但仍是「该改的」 */
export interface RepeatRow { key: string; label: string; times: number; done: number; missed_min: number; shift_count: number; last_date: string | null; first_date: string | null }
export interface HoleRow { label: string; min: number }
export interface TrendPoint { label: string; rate: number | null; days: number }

export interface WeekReportInput {
  week_start: string; week_end: string;
  stat: WindowStat;
  done: DoneRow[];
  /** S2 认掉的：done_cnt=0 且至少 2 次有反向证据 */
  stalled: StalledRow[];
  /** S2 的漏网之鱼：同一件事排了 ≥3 次、也做成过，但只做成 1 次——够不上 S2，仍要进榜（如「考研英语单词」） */
  repeats?: RepeatRow[];
  holes: HoleRow[];
  /** actual/planned 的中位比值，S4 同源；db 层从窗口切片算好传进来 */
  ratio_median?: number | null;
  /** 近 8 周完成率，缺数据的那周给 null */
  trend?: TrendPoint[];
  /** 一句总览（S0 的话），由 db 层算好传进来 */
  summary?: string;
  /** 「数学作业」这类连续遗漏的拆段候选，由 db 层给出 */
  repeatMiss?: { title: string; days: number; min: number } | null;
}

export interface ReportBlock {
  id: 's0' | 'done' | 'stalled' | 'hole' | 'calib' | 'trend' | 'advice';
  label: string;
  line: string;
  rows: { title: string; text: string; flag?: string }[];
  /** 空块也要如实说明为什么空，不能留白让人以为坏了 */
  empty?: string;
}

export interface WeekReport {
  week_start: string; week_end: string;
  blocks: ReportBlock[];
  advice: string;
  /** 建议的承接动作，由 db 层的结论动作白名单给 UI 配按钮（闸门 4） */
  advice_action: string;
}

const pctOf = (v: number | null) => (v == null ? null : Math.round(v * 100));
const short = (d: string) => (d ? d.slice(5).replace('-', '/') : '');

/** 估算校准：比值换算成「40 分钟的事实际做了多少分钟」，别把比值印给用户（闸门 6 的术语黑名单） */
export function calibLine(ratio: number | null, stat: WindowStat): { line: string; suggest_min: number | null } {
  if (ratio == null || stat.planned_cnt < 3) return { line: '这周记录太少，估时准不准还看不出来。', suggest_min: null };
  const act = Math.round((ratio * EST_ANCHOR) / 5) * 5;
  if (ratio >= 1.3) return { line: '你低估了 ' + Math.round((ratio - 1) * 100) + '%：40 分钟的事平均做了 ' + act + ' 分钟。', suggest_min: act };
  if (ratio <= 0.75) return { line: '你排得太宽：40 分钟的事平均只做 ' + act + ' 分钟。', suggest_min: act };
  return { line: '估得挺准：40 分钟的事平均做了 ' + act + ' 分钟。', suggest_min: null };
}

/**
 * 一句下周建议（PRD §4.5 六块之外的「规则版建议」）：一次只给一条，按严重度取第一个命中的。
 * 数据脏的时候先说清「为什么这周的话不能全信」，再谈别的。
 */
function adviceFor(i: WeekReportInput, calib: { line: string; suggest_min: number | null }): { text: string; action: string } {
  if (i.stat.unknown_cnt > 0) {
    return { text: '先判掉 ' + i.stat.unknown_cnt + ' 条没确认的，这些数才作数。', action: 'ask.unknown' };
  }
  if (i.repeatMiss && i.repeatMiss.days >= 3 && i.repeatMiss.min >= 60) {
    const seg = Math.max(1, Math.ceil(i.repeatMiss.min / 30));
    return { text: '「' + i.repeatMiss.title + '」连着 ' + i.repeatMiss.days + ' 天没做成，拆成 ' + seg + ' 段 ≤30 分钟再排。', action: 'task.split' };
  }
  const rep = [...(i.repeats ?? [])].sort((a, b) => b.missed_min - a.missed_min || b.times - a.times)[0];
  if (rep && rep.times >= 3 && rep.missed_min >= 60) {
    return {
      text: '「' + rep.label + '」这周排了 ' + rep.times + ' 次只做成 ' + rep.done + ' 次，这类事务排的量降三成。',
      action: 'task.list_aspect',
    };
  }
  if (calib.suggest_min && calib.suggest_min > EST_ANCHOR) {
    return { text: '下周把 40 分钟的格子都排成 ' + calib.suggest_min + ' 分钟。', action: 'estimate.calib' };
  }
  const hole = [...i.holes].sort((a, b) => b.min - a.min)[0];
  if (hole && hole.min >= 60) {
    return { text: '计划外最多的「' + hole.label + '」花了 ' + formatDuration(hole.min) + '，要么排进去，要么承认它。', action: 'task.to_routine' };
  }
  // 没有要改的就照实说，不编一句鼓励的话（design §0：激励式设计与诚实感互相拆台）
  return { text: '这周没有需要改的口径，照原样记下去。', action: 'view.report' };
}

export function weekReport(i: WeekReportInput): WeekReport {
  const done = [...i.done].sort((a, b) => b.min - a.min);
  const stalled = [...i.stalled].sort((a, b) => b.shift_count - a.shift_count || b.missed_min - a.missed_min);
  // 拖延榜 = S2 认掉的在前，同标题不重复，总长 ≤3（S2 没命中时由 repeats 补齐，否则这块永远空着）
  const extra: StalledRow[] = [...(i.repeats ?? [])]
    .sort((a, b) => b.missed_min - a.missed_min)
    .filter(r => !stalled.some(s => s.title === r.label))
    .map(r => ({ title: r.label, shift_count: r.shift_count, missed_min: r.missed_min, times: r.times, last_date: r.last_date, first_date: r.first_date, done: r.done }));
  const board = [...stalled, ...extra].slice(0, 3);
  // 黑洞榜按时长降序：db 层已经排过，这里再排一次是因为块本身要保证「前三」的语义
  const holes = [...i.holes].sort((a, b) => b.min - a.min);
  const calib = calibLine(i.ratio_median ?? null, i.stat);
  const advice = adviceFor(i, calib);
  const noData = i.stat.days_with_log === 0;

  const blocks: ReportBlock[] = [
    {
      id: 's0', label: '总览',
      // 整周没结账时别印「再记 3 天」这种通用话：要说清是哪一周、缺了几天
      line: noData ? i.week_start + ' – ' + i.week_end + '：' + i.stat.days + ' 天都没结账。' : (i.summary ?? ''),
      rows: [],
    },
    {
      id: 'done', label: '做完的',
      line: done.length ? '做成 ' + done.length + ' 件，共 ' + formatDuration(done.reduce((s, d) => s + d.min, 0)) + '。' : '',
      rows: done.slice(0, 6).map(d => ({
        // 按判定结掉的「做成」可以一个分钟都没有——那种行印「0min」像坏掉了，按件说才诚实
        // 日期在前：读「哪天做成了哪件事」，时长只是附注
        title: d.title, text: short(d.date) + (d.min ? ' · ' + formatDuration(d.min) : ' · 按件'), flag: d.inferred ? '推定' : undefined,
      })),
      empty: done.length ? undefined : (noData ? '这周没有结账，看不到做完的事。' : '排了但没记到一件做成的。'),
    },
    {
      id: 'stalled', label: '这一周该改的',
      line: board.length
        ? '本周有过顺延或未完成的事务共列出 ' + board.length + ' 项。'
        : '',
      rows: board.map(s => ({
        title: s.title,
        // 没定时长的那几件欠的是「件」不是「分钟」：印「欠 0min」等于说这事没欠
        text: '排 ' + s.times + ' 次 · ' + (s.done ? '做成 ' + s.done + ' 次 · ' : '')
          + (s.missed_min ? '欠 ' + formatDuration(s.missed_min) : '都没定时长')
          + (s.first_date ? ' · 首次 ' + short(s.first_date) : ''),
        flag: s.shift_count >= 2 ? '顺延 ×' + s.shift_count : undefined,
      })),
      empty: board.length ? undefined : (noData ? '这周没结账，看不出有没有拖着的事。' : '一件没有：这周做的事都推进了。'),
    },
    {
      id: 'hole', label: '时间去哪儿了（计划外）',
      line: holes.length ? '计划外 ' + formatDuration(i.stat.unplanned_min) + '，最多的一类是「' + holes[0].label + '」。' : '',
      rows: holes.slice(0, 3).map(h => ({ title: h.label, text: formatDuration(h.min) })),
      empty: holes.length ? undefined : '没有计划外的记录（计划外只有补记才会有）。',
    },
    { id: 'calib', label: '估时准不准', line: calib.line, rows: [] },
    {
      id: 'trend', label: '近 8 周完成率',
      line: '',
      rows: (i.trend ?? []).map(t => ({
        // 样本不够的周不印百分比：design AspectBar 的 n<3 置灰规则
        title: t.label,
        // 桶里的完成率可以 >100%（30 分钟的活做了 50 分钟），但趋势线上印 117% 像 bug：
        // 「做成的计划」封顶 100%，多出来的那部分是估时偏低，由估时那块与 S4 说。
        text: t.rate == null || t.days < 3
          ? '没记够'
          : Math.min(100, pctOf(t.rate)!) + '%（' + t.days + ' 天）',
      })),
      empty: (i.trend ?? []).length ? undefined : '还没有 8 周的记录。',
    },
    { id: 'advice', label: '下周改一件', line: advice.text, rows: [] },
  ];
  return {
    week_start: i.week_start, week_end: i.week_end, blocks,
    advice: advice.text, advice_action: advice.action,
  };
}

/**
 * 结论区排序（PRD §4.5 周报块 2）：
 * 默认「坏消息在前」——那才是用户来看周报想要的东西；
 * 但当天没对账、或记录可信度低于闸门 0 时反过来，先给用户能拿分的东西，别在他没确认数据时批评他。
 */
export function sortInsightsFor(
  rows: { rule_id: string; headline: string; action_id: string; severity: 'info' | 'good' | 'warn' }[],
  stat: WindowStat,
): typeof rows {
  const flip = stat.unknown_cnt > 0 || (stat.record_trust != null && stat.record_trust < TRUST_FOR_POSITIVE);
  const order = flip ? { good: 0, info: 1, warn: 2 } : { warn: 0, info: 1, good: 2 };
  const seen = new Set<string>();
  return [...rows]
    .sort((a, b) => order[a.severity] - order[b.severity] || a.rule_id.localeCompare(b.rule_id))
    .filter(r => (seen.has(r.headline) ? false : (seen.add(r.headline), true)));
}

/** 趋势线：断掉的周保留成可见的空格，而不是把线连起来（不假装那周有数据） */
export function trendPoints(weeks: { start: string; rate: number | null; days: number }[]): TrendPoint[] {
  return weeks.map(w => ({
    label: '周 ' + w.start.slice(5).replace('-', '/'),
    rate: w.rate == null ? null : round(w.rate, 3),
    days: w.days,
  }));
}

/**
 * 完成率的外行读法（11-24 :5190 印出过「117%」）：判据里 adherence 故意不封顶（日子截一刀，周就加不回去），
 * 但超过 1 的时候它已经不是「率」——做掉的比排的还多。所以条画到顶、数字印 100%+，
 * 那句解释写在图下面，而不是把 117 摆给人看让人猜这是啥。
 */
export const pctLabel = (x: number | null): string =>
  x == null ? '没数' : Math.round(Math.min(1, x) * 100) + (x > 1 ? '%+' : '%');

/** 同一个口径下的数：算平均时也要先封顶，否则一个超计划的周能把八周平均抬到不像话 */
export const capped = (x: number | null): number | null => (x == null ? null : Math.min(1, Math.max(0, x)));
