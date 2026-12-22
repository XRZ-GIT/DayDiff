/**
 * 探测器登记 + 窗口聚合 + insight 落库去重（analytics §5、§7、§10）。
 * 三条硬规定：
 * 1. 结论是库里的行，不是模型的实时输出——翻历史、换设备、刷新都只读缓存，0 计算 0 调用；
 * 2. `UNIQUE(rule_id, scope, window_start, fp_l1)` 是「不重复分析」的物理保证，撞约束就算复用；
 * 3. fp_l1 用量化后的指标桶（比值 0.05／时长 5min／占比 5pp）——补记 3 分钟不该让文案重写。
 */
import type {
  DetectorRow, DiffItem, InsightRow, MetricBucketRow, Scope, TaskRow,
} from '../types';
import type { AspectWindow, DetectInput, DetectOutput, InsightCandidate, TaskWindow, WindowStat } from '../core/detect';
import { MIN_DAYS, detectAll } from '../core/detect';
import { returnState } from './returnState';
import { completionRate } from '../core/reconcile';
import { addDays, rangeDates, weekStart } from '../core/date';
import { fp } from '../core/normalize';
import { get, all, put, weekStartsOnMonday } from './db';
import { materializeBucket, previewDay, rangeReports, reportItems } from './diff';

/** 首发启用的 6 条（§7 detector 表注释）；§1.3 的实验池登记但 enabled=0，不进首发 */
export const SHIPPING = ['S0', 'S1', 'S2', 'S3', 'S4', 'S5'];
const ENABLED = SHIPPING;
const POOL: [string, string][] = [
  ['A3', '空计划'], ['A4', '分类别估时'], ['A5', '假计划'],
  ['B3', '伪完成'], ['B4', '放弃未登记'], ['B5', '补上延迟'],
  ['C1', '高效时段'], ['C2', '底图挤压相关'], ['C4', '周几断裂'],
  ['D1', '计划外黑洞'], ['D2', '重点错位／特定时段必崩'], ['D4', '碎片化'],
  ['E1', 'E 组趋势'],
];

/** 阈值改了必须同时把 version +1：fp_l1 含 rule_ver，否则旧结论会带着新阈值继续复用 */
export const DETECTOR_PARAMS: Record<string, string> = {
  S0: '{"read":"metric_bucket","unknown_first_line":1}',
  S1: '{"slice_n":5,"ad_max":0.6,"gap_pp":12,"topk":2}',
  S2: '{"planned_min":3,"missed_min":2,"unknown_max":1,"topk":3}',
  S3: '{"done_min":2,"ok_ratio":1.2,"shift_max":0,"topk":3}',
  S4: '{"slice_n":5,"high":1.3,"low":0.75,"quantize":0.1,"topk":1}',
  S5: '{"ma_days":3,"drops":2,"coverage_max":0.5}',
};

export async function ensureDetectors(): Promise<number> {
  const rows = await all('detector');
  const have = new Map(rows.map(r => [r.id, r]));
  const put_rows: DetectorRow[] = [];
  const mk = (id: string, enabled: 0 | 1): DetectorRow => ({
    id, enabled, params_json: DETECTOR_PARAMS[id] ?? '{"status":"未实现"}',
    version: 1, silenced_until: null,
  });
  for (const id of ENABLED) if (!have.has(id)) put_rows.push(mk(id, 1));
  for (const [id] of POOL) if (!have.has(id)) put_rows.push(mk(id, 0));
  for (const r of put_rows) await put('detector', r);
  return put_rows.length;
}

/** 登记表 → core 需要的三张表；缺登记时按「启用」处理，别让一次没写入把分析全关掉 */
export async function detectorFlags(): Promise<{ enabled: Record<string, 0 | 1>; silenced_until: Record<string, string | null>; version: Record<string, number> }> {
  const rows = await all('detector');
  const enabled: Record<string, 0 | 1> = {};
  const silenced_until: Record<string, string | null> = {};
  const version: Record<string, number> = {};
  for (const r of rows) {
    enabled[r.id] = r.enabled;
    silenced_until[r.id] = r.silenced_until ?? null;
    version[r.id] = r.version;
  }
  return { enabled, silenced_until, version };
}

export interface WindowData {
  scope: Scope; window_start: string; window_end: string;
  stat: WindowStat; tasks: TaskWindow[]; aspects: AspectWindow[];
  log_cnt_by_day: number[];
  bucket: MetricBucketRow | null;
  /** 已结账的天数（点过「结账」的那天）；与 stat.days_with_log「有实录的天数」在补记日会分叉 */
  settled_days: number;
  actual_min: number;
  settled_dates: string[];
  changed_dates: string[];
  unknown_planned: number;
  input: DetectInput;
}

/** 窗口 = 已结账日报告的加总；没结账的天按「无数据」计入分母，不假装它们不存在 */
async function windowRows(start: string, end: string) {
  const dates = rangeDates(start, end);
  // 只有「用户结过账」的日子参与分析（§5：日结只处理已确认的那天）——今天还没过完，
  // 把它的未记录格子算成 unknown 会把整月/整年的可信度压到闸门 0 以下，结论永远出不来。
  const reports = (await rangeReports(start, end)).filter(r => r.confirmed_at);
  const perDay = new Map(reports.map(r => [r.date, r]));
  const dayBuckets = await Promise.all(dates.map(d => get('metric_bucket', ['day', d])));
  const items: DiffItem[] = [];
  const itemsWithDate: (DiffItem & { date: string })[] = [];
  for (const r of reports) {
    for (const it of reportItems(r).items) {
      items.push(it);
      itemsWithDate.push({ ...it, date: r.date });
    }
  }
  return { dates, reports, perDay, dayBuckets, items, itemsWithDate };
}

const ratioOf = (it: DiffItem): number | null =>
  (it.planned_min > 0 && it.actual_min > 0 ? it.actual_min / it.planned_min : null);

function taskSlices(rows: (DiffItem & { date: string })[], tasks: Map<string, TaskRow>) {
  const acc = new Map<string, {
    task_id: string; title: string; state: TaskRow['state']; aspect_top: string | null;
    planned_cnt: number; done_cnt: number; missed_cnt: number; unknown_cnt: number; shift_cnt: number;
    planned_min: number; done_min: number; first_date: string; last_date: string; last_done_date: string | null;
    ratios: number[]; planned_ids: string[]; missed_ids: string[]; done_ids: string[];
  }>();
  for (const it of rows) {
    if (!it.task_id || !it.plan_slot_id) continue;
    const t = tasks.get(it.task_id);
    const cur = acc.get(it.task_id) ?? {
      task_id: it.task_id, title: t?.title ?? it.title, state: t?.state ?? 'ready', aspect_top: it.aspect_top,
      planned_cnt: 0, done_cnt: 0, missed_cnt: 0, unknown_cnt: 0, shift_cnt: 0,
      planned_min: 0, done_min: 0, first_date: it.date, last_date: it.date, last_done_date: null,
      ratios: [], planned_ids: [], missed_ids: [], done_ids: [],
    };
    if (it.bucket === 'shifted') {
      cur.shift_cnt += 1;
      acc.set(it.task_id, cur);
      continue;
    }
    cur.planned_cnt += 1;
    cur.planned_min += it.planned_min;
    cur.done_min += it.actual_min;
    cur.planned_ids.push(it.plan_slot_id);
    if (it.date > cur.last_date) cur.last_date = it.date;
    if (it.date < cur.first_date) cur.first_date = it.date;
    if (it.bucket === 'done' || it.bucket === 'overrun' || it.bucket === 'early') {
      cur.done_cnt += 1;
      cur.done_ids.push(it.plan_slot_id);
      if (!cur.last_done_date || it.date > cur.last_done_date) cur.last_done_date = it.date;
    }
    if (it.bucket === 'missed') { cur.missed_cnt += 1; cur.missed_ids.push(it.plan_slot_id); }
    if (it.bucket === 'dropped') cur.missed_ids.push(it.plan_slot_id);
    if (it.bucket === 'unknown' && it.outcome !== 'done_inferred') cur.unknown_cnt += 1;
    const r = ratioOf(it);
    if (r != null) cur.ratios.push(r);
    acc.set(it.task_id, cur);
  }
  return [...acc.values()];
}

/** aspect 切片按窗口重新聚合，不读 metric_aspect 的周/月行：那边是按桶缓存的，口径要跟这里同步才敢用 */
async function aspectSlices(rows: (DiffItem & { date: string })[], labels: Map<string, string>) {
  interface Slice { aspect: string; label: string; planned_min: number; done_min: number; missed_min: number;
    planned_cnt: number; done_cnt: number; n: number; unclassified_min: number; ratios: number[]; ids: string[] }
  const acc = new Map<string, Slice>();
  let unclassifiedMin = 0;
  let unclassifiedN = 0;
  const slice = (key: string): Slice => {
    const cur = acc.get(key) ?? {
      aspect: key, label: labels.get(key) ?? (key === '__none__' ? '没认出来的事' : key),
      planned_min: 0, done_min: 0, missed_min: 0, planned_cnt: 0, done_cnt: 0,
      n: 0, unclassified_min: 0, ratios: [], ids: [],
    };
    acc.set(key, cur);
    return cur;
  };
  for (const it of rows) {
    const key = it.aspect_top ?? '__none__';
    const cur = slice(key);
    if (it.bucket === 'shifted') continue;
    cur.planned_min += it.planned_min;
    cur.ids.push(it.plan_slot_id ?? 'log:' + it.title);
    if (it.bucket === 'done' || it.bucket === 'overrun' || it.bucket === 'early') {
      cur.done_min += it.actual_min;
      if (it.plan_slot_id) cur.done_cnt += 1;
    }
    if (it.bucket === 'missed') cur.missed_min += it.planned_min;
    const r = ratioOf(it);
    if (r != null) cur.ratios.push(r);
    if (it.plan_slot_id) { cur.n += 1; cur.planned_cnt += 1; }
    // 未归类那一格同时是「还有多少没认出来」的计数，S1 必须把它显示出来而不是当 0
    if (!it.aspect_top && it.plan_slot_id) { unclassifiedMin += it.planned_min; unclassifiedN += 1; }
  }
  const out = [...acc.values()];
  const none = acc.get('__none__');
  if (none) none.n = unclassifiedN;
  for (const a of out) if (a.aspect !== '__none__') a.unclassified_min = unclassifiedMin;
  return out;
}

/** aspect id → 中文名（kb 的类目树）；取不到就用 id 本身，S1 的闸门 6 会因为太长而拒收，不会漏出一句怪话 */
export async function aspectLabels(): Promise<Map<string, string>> {
  const rows = await all('aspect');
  const m = new Map<string, string>();
  for (const r of rows) m.set(r.id, r.label);
  for (const r of rows) {
    const top = r.id.split('/')[0];
    if (top !== r.id && !m.has(top)) m.set(top, r.label);
  }
  return m;
}

/** 分析窗口。结束日超过 capDate（一般传今天）就截断——本周还没过完，覆盖率不该按 7 天算 */
export function windowFor(scope: Scope, ref: string, capDate?: string, monday = true): { start: string; end: string } {
  const raw = (() => {
    if (scope === 'day') return { start: ref, end: ref };
    if (scope === 'week') { const s = weekStart(ref, monday); return { start: s, end: addDays(s, 6) }; }
    if (scope === 'month') {
      const s = ref.slice(0, 7) + '-01';
      const [y, m] = [Number(ref.slice(0, 4)), Number(ref.slice(5, 7))];
      return { start: s, end: s.slice(0, 7) + '-' + String(new Date(y, m, 0).getDate()).padStart(2, '0') };
    }
    return { start: ref.slice(0, 4) + '-01-01', end: ref.slice(0, 4) + '-12-31' };
  })();
  return capDate && capDate < raw.end ? { start: raw.start, end: capDate } : raw;
}

/** 窗口聚合：S0 直读桶，S1-S5 用日报告的明细行（桶里没有 task/aspect 级明细，硬要读就没法判） */
export async function windowData(scope: Scope, start: string, end: string): Promise<WindowData> {
  const [{ dates, reports, dayBuckets, itemsWithDate }, bucket, tasks, labels, flags] = await Promise.all([
    windowRows(start, end), get('metric_bucket', [scope, start]), all('task'), aspectLabels(), detectorFlags(),
  ]);
  const byId = new Map(tasks.map(t => [t.id, t]));
  const b: MetricBucketRow | null = bucket ?? null;
  const snapshots = reports.map(reportItems);
  const m = snapshots.map(r => r.metrics);
  const plannedWork = m.reduce((s, x) => s + x.planned_work_min, 0);
  // 件数三兄弟：老库（11-26 之前写的报告）没有这几列，缺就当 0——宁可少说一句，也别把整窗算成 NaN
  const itemPlanned = m.reduce((s, x) => s + (x.item_planned_cnt ?? 0), 0);
  const itemDone = m.reduce((s, x) => s + (x.item_done_cnt ?? 0), 0);
  const itemOwn = m.reduce((s, x) => s + (x.item_own_cnt ?? 0), 0);
  const itemSettled = m.reduce((s, x) => s + (x.item_settled_cnt ?? 0), 0);
  const trust = itemOwn > 0 ? Math.min(1, itemSettled / itemOwn) : null;
  const changed = reports.filter(r => r.needs_recompute).map(r => r.date);
  const unknown_ids = itemsWithDate.filter(i => i.bucket === 'unknown').map(i => i.plan_slot_id ?? '');
  const stat: WindowStat = {
    planned_min: m.reduce((s, x) => s + x.planned_min, 0),
    done_min: m.reduce((s, x) => s + x.done_min, 0),
    missed_min: m.reduce((s, x) => s + x.missed_min, 0),
    unknown_min: m.reduce((s, x) => s + x.unknown_min, 0),
    excluded_min: m.reduce((s, x) => s + x.excluded_min, 0),
    excluded_cnt: m.reduce((s, x) => s + x.excluded_cnt, 0),
    unplanned_min: m.reduce((s, x) => s + x.unplanned_min, 0),
    planned_cnt: m.reduce((s, x) => s + x.planned_cnt, 0),
    done_cnt: m.reduce((s, x) => s + x.done_cnt, 0),
    missed_cnt: m.reduce((s, x) => s + x.missed_cnt, 0),
    unknown_cnt: unknown_ids.length,
    shift_cnt: m.reduce((s, x) => s + x.shift_cnt, 0),
    item_planned_cnt: itemPlanned, item_done_cnt: itemDone,
    item_own_cnt: itemOwn, item_settled_cnt: itemSettled,
    unplanned_cnt: snapshots.reduce((s, r) => s + r.unplanned.length, 0),
    item_rate: changed.length ? null : completionRate(itemPlanned, itemDone, trust, m.some(x => x.actual_min > 0 || x.score_gate === 'ok')),
    timeless_cnt: m.reduce((s, x) => s + (x.timeless_cnt ?? 0), 0),
    timeless_min: m.reduce((s, x) => s + (x.timeless_min ?? 0), 0),
    // 比率一律用汇总后的分子分母重算，不平均日比率（analytics §S8 的反平均陷阱）
    adherence: plannedWork > 0 ? Math.min(1, m.reduce((s, x) => s + (x.adherence ?? 0) * x.planned_work_min, 0) / plannedWork) : null,
    // 闸门 0 按件数：结没结账和事情长短无关（11-26 口径）
    record_trust: trust,
    // 有数据的天数：日桶里 log_cnt>0 的那天就算一天（§10「周需 ≥3 天有记录」的口径）
    days_with_log: dayBuckets.filter(x => (x?.log_cnt ?? 0) > 0).length,
    days: dates.length,
    unknown_ids,
  };
  const log_cnt_by_day = dates.map((_, i) => dayBuckets[i]?.log_cnt ?? 0);
  const input: DetectInput = {
    scope, window_start: start, window_end: end, stat,
    tasks: taskSlices(itemsWithDate, byId),
    aspects: await aspectSlices(itemsWithDate, labels),
    log_cnt_by_day,
    // S0 是 L0 直读、不是探测器，登记表里没有开关；这里只把 S1-S5 交给闸门判断
    enabled: Object.fromEntries(Object.entries(flags.enabled).filter(([k]) => k !== 'S0')) as Record<string, 0 | 1>,
    silenced_until: flags.silenced_until,
  };
  return {
    scope, window_start: start, window_end: end, stat, tasks: input.tasks, aspects: input.aspects,
    log_cnt_by_day, bucket: b, settled_days: reports.length, actual_min: m.reduce((sum, day) => sum + day.actual_min, 0),
    settled_dates: reports.map(r => r.date),
    changed_dates: changed, unknown_planned: itemsWithDate.filter(i => i.work && i.bucket === 'unknown').length, input,
  };
}

// 取下沿：桶是「变化不到一格就不算变」，四舍五入会让补记 3 分钟跨到上一格、白写一条新结论
const q = { min: (v: number) => Math.floor(v / 5) * 5, ratio: (v: number) => Math.floor(v / 0.05) * 0.05, pp: (v: number) => Math.floor(v / 5) * 5 };

/**
 * fp_l1 = hash(rule_id + scope + 量化后的指标桶 + 证据 id 集 + rule_ver)（analytics §5）。
 * 量化是防漏主阀门：时长 5min、比值 0.05、占比 5pp——补记 3 分钟不会让文案重写。
 */
export function fpL1(c: InsightCandidate, ruleVer: number): string {
  const quant = Object.entries(c.metrics).map(([k, v]) => {
    if (typeof v !== 'number') return k + '=' + String(v);
    if (/^(adherence|record_trust|coverage|ratio|ratio_median)$/.test(k)) return k + '=' + q.ratio(v).toFixed(2);
    if (/(_pp)$/.test(k)) return k + '=' + q.pp(v);
    if (/(_min)$/.test(k)) return k + '=' + q.min(v);
    return k + '=' + v;
  }).join(',');
  const ev = [...c.evidence_ids].sort().join(',');
  return fp([c.rule_id, c.scope, c.window_start, c.verdict, quant, ev, ruleVer].join('|'));
}

/** 写一条结论；撞唯一约束说明这个窗口已经说过同样的话，直接复用旧行——代码路径上不存在第二次消耗 */
export async function writeInsight(c: InsightCandidate, ruleVer: number): Promise<{ row: InsightRow; fresh: boolean }> {
  const fp1 = fpL1(c, ruleVer);
  const id = c.rule_id + '|' + c.scope + '|' + c.window_start + '|' + fp1;
  const hit = await get('insight', id);
  if (hit) return { row: hit, fresh: false };
  const row: InsightRow = {
    id, rule_id: c.rule_id, scope: c.scope, window_start: c.window_start, window_end: c.window_end,
    fp_l1: fp1, fp_l2: null,
    verdict: c.verdict, severity: c.severity,
    metrics_json: JSON.stringify(c.metrics),
    // 无证据即拒收（§7.1）：存的是库里行的 id 集合，UI 点开就能看到原始时段
    evidence_json: JSON.stringify(c.evidence_ids),
    headline: c.headline, action_id: c.action_id,
    narrative: c.reason, narrative_src: 'template',
    model_id: null, prompt_version: null, tokens_in: 0, tokens_out: 0,
    created_at: new Date().toISOString(), delivered_at: null, ack: null,
  };
  await put('insight', row);
  return { row, fresh: true };
}

export interface RunResult {
  scope: Scope; window_start: string; window_end: string;
  rows: InsightRow[]; fresh: number; reused: number;
  output: DetectOutput;
  /** 这条窗口够不够格开口（§10 数据不足即沉默） */
  warm: boolean;
}

/** 跑一个窗口：物化桶 → 聚合 → 探测器 → 落库 → 记游标。重复调用同一窗口只读缓存。 */
export async function runWindow(scope: Scope, start: string, end: string): Promise<RunResult> {
  await ensureDetectors();
  await materializeBucket(scope, start);
  const data = await windowData(scope, start, end);
  const output = detectAll(data.input);
  const { version } = await detectorFlags();
  const written: InsightRow[] = [];
  let fresh = 0, reused = 0;
  for (const c of output.insights) {
    const r = await writeInsight(c, version[c.rule_id] ?? 1);
    written.push(r.row);
    if (r.fresh) fresh++; else reused++;
  }
  await put('analysis_state', { scope, analyzed_through: end, last_fp: data.bucket?.fp_l0 ?? 'no_bucket', updated_at: new Date().toISOString() });
  return { scope, window_start: start, window_end: end, rows: written, fresh, reused, output, warm: data.stat.days_with_log >= (MIN_DAYS[scope] ?? 1) };
}

/** 增量：游标已经覆盖到窗口末尾、且桶指纹没变 → 一次计算都不做，只把库里的行交出去 */
export async function ensureAnalysis(scope: Scope, ref: string, capDate?: string, monday?: boolean): Promise<RunResult> {
  const { start, end } = windowFor(scope, ref, capDate, monday ?? await weekStartsOnMonday());
  const [state, bucket] = await Promise.all([get('analysis_state', scope), get('metric_bucket', [scope, start])]);
  if (state?.analyzed_through && state.analyzed_through >= end && bucket && state.last_fp === bucket.fp_l0) {
    const [rows, data] = await Promise.all([all('insight'), windowData(scope, start, end)]);
    const hit = rows.filter(i => i.scope === scope && i.window_start === start);
    return { scope, window_start: start, window_end: end, rows: hit, fresh: 0, reused: hit.length, output: { insights: [], gate0: null, silent: [] }, warm: data.stat.days_with_log >= (MIN_DAYS[scope] ?? 1) };
  }
  return runWindow(scope, start, end);
}

/**
 * 静默一个探测器到某天（S5 的「别的提醒我先按住」在库里的落点）。
 * 只写 silenced_until，不关 enabled——到期后 skipReason 判不出，探测器自己回来，不需要谁去记得恢复。
 */
export async function silenceDetector(id: string, until: string): Promise<DetectorRow> {
  const cur = (await get('detector', id)) ?? { id, enabled: 1 as const, params_json: DETECTOR_PARAMS[id] ?? '{}', version: 1, silenced_until: null };
  const row: DetectorRow = { ...cur, silenced_until: until };
  await put('detector', row);
  return row;
}

/** 提前恢复：设页与自测用它把静默解开 */
export async function wakeDetector(id: string): Promise<void> {
  const cur = await get('detector', id);
  if (cur) await put('detector', { ...cur, silenced_until: null });
}

/** §10 节律里「用户能在设页开关探测器」的入口；关掉的行下次 runWindow 就不跑 */
export async function setDetectorEnabled(id: string, enabled: 0 | 1): Promise<void> {
  const cur = await get('detector', id);
  if (cur) await put('detector', { ...cur, enabled });
}

/** 探测器登记表原样交给设置页（PRD §4.6：每条规则都能开关） */
export async function listDetectors(): Promise<DetectorRow[]> {
  // 只把首发那 6 条交给设置页：实验池那 13 行（A3…E1）在库里恒 enabled=0，
  // 摆给用户就是一排既看不懂又打不开的开关（11-24 用户："结论探测器这个东西不明所以"）。
  const rows = await all('detector');
  return rows.filter(d => SHIPPING.includes(d.id)).sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * 此刻还静默着的探测器：silenced_until 含当天，第二天自己回来，不需要谁记得恢复。
 * 判据与 detect.ts 的 skipReason 同一式子（until >= 比较日），否则「设置页说静默着、
 * 报告页却已经把结论算出来了」会同时成立。
 */
export async function silentFor(today: string): Promise<Record<string, string>> {
  const flags = await detectorFlags();
  const out: Record<string, string> = {};
  for (const [id, until] of Object.entries(flags.silenced_until)) {
    if (until && until >= today) out[id] = until;
  }
  return out;
}

export async function listInsights(scope?: Scope): Promise<InsightRow[]> {
  const rows = await all('insight');
  return (scope ? rows.filter(r => r.scope === scope) : rows)
    .sort((a, b) => (b.window_start + b.created_at).localeCompare(a.window_start + a.created_at));
}

export async function ackInsight(id: string, ack: string): Promise<void> {
  const row = await get('insight', id);
  if (!row) return;
  await put('insight', { ...row, ack, delivered_at: row.delivered_at ?? new Date().toISOString() });
}

// ── 追问预算（analytics §10.1）─────────────────────────────────────────────────
// 问得越多数据越脏：用户被问烦就开始乱点，unknown 就从「诚实的空」变成「假的填」。
// 所以追问本身按窗口配额发，超预算的静默转 unknown，等下一次结账再问。
export const ASK_BUDGET = { day: 3, rescue: 2, week: 0, month: 0, year: 0 } as const;

export interface AskRow {
  plan_slot_id: string; task_id: string | null; title: string; date: string;
  planned_min: number; overdue: boolean; confidence: number;
  /** 计划时长 × 是否过 due：§10.1 里日终优先问的那几条 */
  score: number;
}

const askFrom = (it: DiffItem, task: TaskRow | undefined, date: string): AskRow => {
  const overdue = !!task?.due_date && task.due_date < date;
  return {
    plan_slot_id: it.plan_slot_id ?? '', task_id: it.task_id, title: it.title, date,
    planned_min: it.planned_min, overdue, confidence: it.confidence,
    score: Math.max(1, it.planned_min) * (overdue ? 2 : 1),
  };
};

/** 日终追问：当天 unknown，按「计划时长 × 是否过 due」排序，最多 3 条 */
export async function dayAsks(date: string): Promise<AskRow[]> {
  if (date <= ((await returnState())?.through ?? '')) return [];
  const [res, tasks] = await Promise.all([previewDay(date), all('task')]);
  const byId = new Map(tasks.map(t => [t.id, t]));
  return res.items
    .filter(i => i.plan_slot_id && i.bucket === 'unknown')
    .map(i => askFrom(i, i.task_id ? byId.get(i.task_id) : undefined, date))
    .sort((a, b) => b.score - a.score || b.planned_min - a.planned_min)
    .slice(0, ASK_BUDGET.day);
}

/**
 * T+7 回捞：上周仍 unknown、且同 entity 后来有动静的（那条事换了个说法被记录了，或又有排期）——
 * 记忆已经冷却，只问有价值的，上限 2 条。
 */
export async function rescueAsks(today: string): Promise<AskRow[]> {
  const through = (await returnState())?.through;
  const from = through && through >= addDays(today, -8) ? addDays(through, 1) : addDays(today, -8), to = addDays(today, -1);
  const [tasks, logs, slots] = await Promise.all([all('task'), all('log_entry'), all('plan_slot')]);
  const byId = new Map(tasks.map(t => [t.id, t]));
  const entityLater = new Set<string>();
  for (const l of logs) if (l.date >= from) { const e = byId.get(l.task_id ?? '')?.entity; if (e) entityLater.add(e); }
  for (const s of slots) if (s.date >= from && s.task_id) { const e = byId.get(s.task_id)?.entity; if (e) entityLater.add(e); }
  const out: AskRow[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const res = await previewDay(d);
    for (const it of res.items) {
      if (!it.plan_slot_id || it.bucket !== 'unknown') continue;
      const t = it.task_id ? byId.get(it.task_id) : undefined;
      if (!t?.entity || !entityLater.has(t.entity)) continue;
      out.push(askFrom(it, t, d));
    }
  }
  return out.sort((a, b) => b.planned_min - a.planned_min).slice(0, ASK_BUDGET.rescue);
}
