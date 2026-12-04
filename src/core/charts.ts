/**
 * 图表的数据整形（design §4.2 三重编码：色 ＋ 形状/纹理 ＋ 文字，缺一样就不算画完）。
 * 这里只做纯计算：把桶分钟数、日序列、时段分布算成"条宽百分比"，UI 只管画。
 * 为什么算子放在 core：图表最容易出错的地方不是画，是把 0 当 24、把没结账的天算进分母。
 */
import type { Bucket } from '../types';

/** 桶 → 展示顺序与配色类名（与 ui/TimeAxis 的 BUCKET_LABEL 同一套口径，不另发明名字） */
export interface BucketSeg {
  bucket: Bucket | string;
  label: string;
  min: number;
  /** 占总时长的百分比（保留一位小数）；总时长为 0 时全为 0，UI 要显示空态而不是画一根空条 */
  pct: number;
}

const ORDER: [Bucket | string, string][] = [
  ['done', '已完成'], ['overrun', '超时'], ['early', '提前收工'],
  ['partial', '没做完'], ['shifted', '已顺延'], ['missed', '没做'], ['unknown', '没判定'], ['unplanned', '计划外'],
];

/**
 * 把「桶 → 分钟」压成一条堆叠段的组成。
 * 计划没做完（missed）与没判定（unknown）必须都出现在条上：把它们藏起来就等于把账做小。
 */
export function bucketSegments(totals: Record<string, number>): BucketSeg[] {
  const rows = ORDER
    .map(([b, label]) => ({ bucket: b, label, min: Math.max(0, Math.round(totals[b] ?? 0)) }))
    .filter(r => r.min > 0);
  const sum = rows.reduce((s, r) => s + r.min, 0);
  if (!sum) return [];
  return rows.map(r => ({ ...r, pct: Number(((r.min / sum) * 100).toFixed(1)) }));
}

/** 件数版：报告顶环/图例/日柱都按事件数说（11-26 用户：有的事就是长有的事就是短） */
export interface BucketCountSeg { bucket: string; label: string; n: number; pct: number }

export function bucketCounts(cnt: Record<string, number>): BucketCountSeg[] {
  const rows = [...ORDER, ['dropped', '不做了']]
    .map(([b, label]) => ({ bucket: String(b), label, n: Math.max(0, Math.round(cnt[b] ?? 0)) }))
    .filter(r => r.n > 0);
  const sum = rows.reduce((s, r) => s + r.n, 0);
  if (!sum) return [];
  return rows.map(r => ({ ...r, pct: Number(((r.n / sum) * 100).toFixed(1)) }));
}

/** 一天一对柱的件数版：没结账的天就是 0，不补平均数 */
export interface DayCount {
  label: string;
  wd?: number;
  plan: number;
  done: number;
  from?: string;
  to?: string;
  settled?: number;
}

export function planActualByCount(pairs: DayCount[]): { pairs: DayCount[]; max: number; days: number } {
  const clean = pairs.map(p => ({ ...p, plan: Math.max(0, Math.round(p.plan)), done: Math.max(0, Math.round(p.done)) }));
  return { pairs: clean, max: Math.max(0, ...clean.flatMap(p => [p.plan, p.done])), days: clean.length };
}

export interface HourCell { hour: number; min: number; level: 0 | 1 | 2 | 3 }

export function hourBuckets(spans: { start: number; end: number; minutes: number }[]): HourCell[] {
  const per = new Array(24).fill(0) as number[];
  for (const s of spans) {
    if (!(s.minutes > 0)) continue;
    // 按"这一段与每个小时的交集分钟"摊，而不是按起止落在哪两格：
    // 10:30-11:00 记 30 分钟，就该 10 点 15 分钟、11 点 15 分钟，全算进 10 点是虚高。
    const from = Math.max(0, Math.floor(s.start / 60));
    const to = Math.min(23, Math.floor(Math.max(s.start, s.end) / 60));
    if (s.end <= s.start) {                       // 夜班那种 22:00-06:00：只算当天这一段，跨夜归次日
      for (let h = from; h <= 23; h += 1) per[h] += Math.max(0, Math.min((h + 1) * 60, s.start + s.minutes) - h * 60);
      void to;
      continue;
    }
    for (let h = from; h <= to; h += 1) {
      const lo = Math.max(s.start, h * 60);
      const hi = Math.min(s.end, (h + 1) * 60);
      if (hi > lo) per[h] += hi - lo;
    }
  }
  const peak = Math.max(0, ...per);
  const level = (v: number): HourCell['level'] => {
    if (v <= 0 || peak <= 0) return 0;
    const t = v / peak;
    return t >= 0.8 ? 3 : t >= 0.45 ? 2 : 1;
  };
  return per.map((v, hour) => ({ hour, min: Math.round(v), level: level(v) }));
}
