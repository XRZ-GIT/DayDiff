/**
 * 今日页时间轴的几何（PRD §5 首屏、§4.2 空隙与计划超载、design §4.4 同源栅格）。
 * 纯函数：所有像素由 CSS 的 --hour 派生，这里只算分钟，避免第二套数（design §9「网格同源」）。
 */
import { mergeSpans, parseHM, toHM, type Span } from './date';

export type AxisKind = 'baseline' | 'plan' | 'actual' | 'unplanned';

export interface AxisSource {
  id: string;
  start_time: string | null;
  end_time: string | null;
  minutes: number | null;
  title: string;
  task_id?: string | null;
  /** 底图格没有 plan_slot；实录块要区分「计划外」（无 plan）与对上号的实录 */
  kind: AxisKind;
  /** 计划块的预计 / 实录块的实填，主句都用它 */
  planned_min?: number;
  locked?: boolean;
}

export interface AxisItem extends AxisSource {
  start: number;
  end: number;
  col: number;
  cols: number;
  /** 超出并排上限的块不进轴，收进该时段「＋N 件」胶囊（design §5 TimeAxis） */
  overflow: boolean;
}

export interface AxisGap { start: number; end: number; min: number }

export interface DayAxis {
  items: AxisItem[];
  /** 额度口径的空隙（不含计划），顶部「可计划 X」与超载比例都按它算 */
  gaps: AxisGap[];
  /** 画布上的空隙：再把计划块挖掉，「空隙 Nmin ＋填一件事」才不会被压在块底下 */
  draw_gaps: AxisGap[];
  /** 可计划时长 = 显示窗口 − 底图 − 已确认实录（PRD §4.2：计划本身不吃掉空隙，否则「可计划」退化成计划的另一种写法） */
  free_min: number;
  planned_min: number;
  /** planned/free；>1.2 时 UI 要提示计划超载（PRD §4.2 硬约束） */
  load: number | null;
  from_min: number;
  to_min: number;
  overflow_cnt: number;
}

const DAY = 1440;
/** 一天的显示下限：07:00–23:00。有早课/夜自习时向外长，但不会因为只排了一件事就缩回去 */
const WAKE = 7 * 60, SLEEP = 23 * 60;
/** 一格 = 15 分钟（design §4.4），比这更窄的空隙不值得出现一个可点入口 */
const MIN_DRAW_GAP = 15;

const sp = (a: number, b: number): Span => ({ start: a, end: b, minutes: Math.max(0, b - a) });

/** 没写时段的清单轨不进时间轴——它没有「哪个时间段」的答案（analytics §3.0.1） */
function toItems(src: AxisSource[]): AxisItem[] {
  const out: AxisItem[] = [];
  for (const s of src) {
    if (!s.start_time || !s.end_time) continue;
    const start = parseHM(s.start_time);
    let end = parseHM(s.end_time);
    if (end <= start) end += DAY;                       // 跨时段（02:00-04:00 归前一天）
    // 画布只到 24:00：跨日的块按当天末尾截断，真实时长仍在 minutes 里
    out.push({ ...s, start, end: Math.min(end, DAY), col: -1, cols: 1, overflow: false });
  }
  return out.sort((a, b) => a.start - b.start || a.end - b.end);
}

/**
 * 分簇贪心排列：先把「传递重叠」的块归成一簇，簇内依次放进第一个空列。
 * 跨簇不相干的块不能互相挤——否则单件事也会被算成三列宽（design §5 TimeAxis 的列数上限是给重叠用的）。
 * 簇内列数用满 maxCols 后剩下的标 overflow，交给该时段的「＋N 件」胶囊。
 */
export function packColumns(items: AxisItem[], maxCols: number): { cols: number; overflow_cnt: number } {
  const sorted = [...items].sort((a, b) => a.start - b.start || a.end - b.end);
  let overflow_cnt = 0;
  const flush = (cluster: AxisItem[]) => {
    const used: number[] = [];                              // 每列已占用到的分钟
    for (const it of cluster) {
      let col = used.findIndex(end => end <= it.start);
      if (col < 0) {
        if (used.length >= maxCols) { it.overflow = true; overflow_cnt++; continue; }
        col = used.length;
        used.push(0);
      }
      used[col] = it.end;
      it.col = col;
    }
    const n = Math.max(1, used.length);
    for (const it of cluster) if (!it.overflow) it.cols = n;
  };
  let cluster: AxisItem[] = [];
  let clusterEnd = -1;
  for (const it of sorted) {
    if (cluster.length && it.start >= clusterEnd) { flush(cluster); cluster = []; }
    cluster.push(it);
    clusterEnd = Math.max(clusterEnd, it.end);
  }
  flush(cluster);
  return { cols: maxCols, overflow_cnt };
}

export function buildAxis(src: AxisSource[], opts: { maxCols?: number } = {}): DayAxis {
  const maxCols = opts.maxCols ?? 3;
  const items = toItems(src);
  packColumns(items, maxCols);

  const timed = items.filter(i => !i.overflow);
  // 窗口有下限（07:00–23:00）：只按格子外接矩形算的话，排一件事进去一天就塌成一小时，
  // 剩下那半天从画面上消失——「显示不全」的根因是窗口跟着内容缩。
  const lo = timed.length ? Math.floor(Math.min(...timed.map(i => i.start)) / 60) * 60 : WAKE;
  const hi = timed.length ? Math.ceil(Math.max(...timed.map(i => i.end)) / 60) * 60 : SLEEP;
  const from_min = Math.max(0, Math.min(lo, WAKE));
  const to_min = Math.min(DAY, Math.max(hi, SLEEP));
  const window = { start: from_min, end: Math.min(DAY, Math.max(to_min, from_min + 60)) };

  // 底图与实录把时间占掉；计划只是「打算怎么用」，不占可计划额度
  const occupied = mergeSpans(timed.filter(i => i.kind !== 'plan').map(i => sp(i.start, i.end)));
  const gaps: AxisGap[] = [];
  let cur = window.start;
  for (const o of occupied) {
    if (o.start > cur) gaps.push({ start: cur, end: Math.min(o.start, window.end), min: Math.min(o.start, window.end) - cur });
    cur = Math.max(cur, o.end);
  }
  if (cur < window.end) gaps.push({ start: cur, end: window.end, min: window.end - cur });

  const plans = mergeSpans(timed.filter(i => i.kind === 'plan').map(i => sp(i.start, i.end)));
  const drawn: AxisGap[] = [];
  for (const g of gaps) {
    let cur = g.start;
    for (const p of plans) {
      if (p.end <= g.start || p.start >= g.end) continue;
      if (p.start > cur) drawn.push({ start: cur, end: p.start, min: p.start - cur });
      cur = Math.max(cur, p.end);
    }
    if (cur < g.end) drawn.push({ start: cur, end: g.end, min: g.end - cur });
  }
  // 窄过一格的空隙点不到（tap 是 44px，一格只有 16px），不画但照样算进 free_min
  const draw_gaps = drawn.filter(g => g.min >= MIN_DRAW_GAP);

  const free_min = gaps.reduce((s, g) => s + g.min, 0);
  const planned_min = timed.filter(i => i.kind === 'plan').reduce((s, i) => s + (i.minutes ?? 0), 0);
  return {
    items, gaps, draw_gaps, free_min, planned_min,
    load: free_min > 0 ? planned_min / free_min : null,
    from_min: window.start, to_min: window.end,
    overflow_cnt: items.filter(i => i.overflow).length,
  };
}

/**
 * 「没定钟点」的一句话到底落在哪一格（用户 11-24：完全没时间点就排在最前面，被其他事情占了那块地方
 * 就顺延到后面；上午／下午／晚上这种模糊说法也得匹配上对应时段）。
 * 只从画布上真实存在的空隙里挑：没给时长就只钉个点（end=null），
 * 绝不替用户编一段他没说过的时长（那正是上一版「两块互相压」的来源）。
 */
export interface Landing { start: number; end: number | null; deferred: boolean }

export function placeInWindow(gaps: AxisGap[], from: number, minutes: number | null): Landing | null {
  const open = [...gaps].sort((a, b) => a.start - b.start).filter(g => g.end > from);
  if (!open.length) return null;
  if (minutes == null) return { start: Math.max(open[0].start, from), end: null, deferred: false };
  const rooms = open.map(g => Math.min(g.end, 1440) - Math.max(g.start, from));
  const i = rooms.findIndex(room => room >= minutes);
  if (i < 0) return null;                       // 这天装不下：让页面说「先腾一格或挪到别天」，不许硬压
  const start = Math.max(open[i].start, from);
  return { start, end: Math.min(start + minutes, open[i].end), deferred: i > 0 };
}

/** 块的位置与高度：一律从 --hour 派生，UI 不许自己乘像素（design §4.4 四者同源） */
export const axisOffset = (min: number, from_min: number): string =>
  `calc(((${min} - ${from_min}) / 60) * var(--hour))`;
export const axisHeight = (min: number): string => `calc(${min / 60} * var(--hour))`;
export const axisLabel = (min: number): string => toHM(min);
