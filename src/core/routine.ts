import type { RoutineContext, RoutineInstance, RoutineRow, Parity } from '../types';
import { addDays, diffDays, parseHM, parityMatches, semesterWeek, weekdayLabel, weekdayOf } from './date';

/**
 * 底图展开：判据只有一条——该日期命中该 routine 的周期规则（PRD §4.1）。
 * 校园的「单双周」与轮班的「4 周循环」必须走同一个函数；这里出现任何 preset_id / 学期 / 节次分支都算架构越界。
 */

const DOW_TO_NUM: Record<string, number> = { MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6, SU: 7 };
const NUM_TO_DOW = ['', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
const FAR_FUTURE = '9999-12-31';

export const isSingleDayRoutine = (row: RoutineRow): boolean =>
  !row.rrule && row.start_date != null && row.start_date === row.end_date;

export interface Rrule {
  freq: 'DAILY' | 'WEEKLY' | 'MONTHLY';
  interval: number;
  byday: { ord: number | null; dow: number }[];
  until: string | null;
  count: number | null;
  /**
   * 本地扩展（RFC 5545 表达不了"块状日循环"）：`FREQ=DAILY;INTERVAL=3;ON=1,2`。
   * 意思是「3 天一个循环，其中第 1、2 天做」——健身的练两天休一天、做四休二都走这里。
   * 1-based，相对本条自己的 start_date 数起；ON 缺省＝每 INTERVAL 天只做第一天。
   */
  on: number[];
}

export function parseRrule(raw: string): Rrule | null {
  const text = raw.trim().toUpperCase().replace(/^RRULE:/, '');
  if (!text) return null;
  const out: Rrule = { freq: 'WEEKLY', interval: 1, byday: [], until: null, count: null, on: [] };
  let freqSeen = false;
  for (const part of text.split(';').filter(Boolean)) {
    const [key, value] = part.split('=', 2);
    const v = (value ?? '').trim();
    if (key === 'FREQ') {
      if (v === 'DAILY' || v === 'WEEKLY' || v === 'MONTHLY') {
        out.freq = v;
        freqSeen = true;
      }
    } else if (key === 'INTERVAL') out.interval = Math.max(1, Number(v) || 1);
    else if (key === 'ON') {
      // 认不了的值整个丢掉：半个 ON 会让循环算错，不如退回「每 INTERVAL 天一次」
      const nums = v.split(',').map(t => Number(t.trim())).filter(n => Number.isInteger(n) && n >= 1);
      if (nums.length === v.split(',').length) out.on = [...new Set(nums)].sort((a, b) => a - b);
    }
    else if (key === 'BYDAY') {
      for (const token of v.split(',')) {
        const m = /^([+-]?\d*)?([A-Z]{2})$/.exec(token.trim());
        if (m && DOW_TO_NUM[m[2]] !== undefined) out.byday.push({ ord: m[1] ? Number(m[1]) : null, dow: DOW_TO_NUM[m[2]] });
      }
    } else if (key === 'UNTIL') out.until = parseIcsDate(v);
    else if (key === 'COUNT') out.count = Number(v) || null;
  }
  return freqSeen ? out : null;
}

function parseIcsDate(v: string): string | null {
  const digits = v.replace(/[^0-9]/g, '').slice(0, 8);
  if (digits.length < 8) return null;
  return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
}

/** 「练两天休一天」这类块状日循环的写法出口：做 work 天、休 rest 天，一个循环 work+rest 天 */
export function dayCycleRrule(work: number, rest: number): string {
  const w = Math.max(1, Math.round(work));
  const r = Math.max(0, Math.round(rest));
  const interval = w + r;
  const on = Array.from({ length: w }, (_, i) => i + 1).join(',');
  return `FREQ=DAILY;INTERVAL=${interval};ON=${on}`;
}

/** 从 rrule 反解「做几天休几天」；不是块状日循环就返回 null（表单用它决定摆哪组控件） */
export function dayCycleOf(raw: string | null): { work: number; rest: number } | null {
  const r = raw ? parseRrule(raw) : null;
  if (!r || r.freq !== 'DAILY' || !r.on.length || r.on.some((n, i) => n !== i + 1)) return null;
  return { work: r.on.length, rest: r.interval - r.on.length };
}

/** 只看周期规则本身，不看生效区间与例外。 */
function matchesPattern(routine: RoutineRow, date: string, ctx: RoutineContext): boolean {
  const rrule = routine.rrule ? parseRrule(routine.rrule) : null;
  if (rrule) return matchesRrule(routine, rrule, date, ctx);
  if (!routine.weekdays.includes(weekdayOf(date))) return false;
  return parityMatches(routine.week_parity, semesterWeek(date, ctx.anchor_date, ctx.week_starts_on_monday === 1));
}

function matchesRrule(routine: RoutineRow, rrule: Rrule, date: string, ctx: RoutineContext): boolean {
  const seriesStart = routine.start_date ?? ctx.anchor_date;
  if (diffDays(seriesStart, date) < 0) return false;

  if (rrule.freq === 'DAILY') {
    const d = diffDays(seriesStart, date);
    // 有 ON 就是块状日循环：相位从本条自己的起算日数起，第 1 天算命中
    if (!rrule.on.length) return d % rrule.interval === 0;
    return rrule.on.includes((d % rrule.interval) + 1);
  }

  if (rrule.freq === 'WEEKLY') {
    // 间隔从本条日常自己的起算日数起，与 anchor_date 无关；无 BYDAY 时退化为「起算日那个周几」
    const weeks = semesterWeek(date, seriesStart, ctx.week_starts_on_monday === 1) - 1;
    if (weeks % rrule.interval !== 0) return false;
    const dows = rrule.byday.length ? rrule.byday.map((d) => d.dow) : [weekdayOf(seriesStart)];
    return dows.includes(weekdayOf(date));
  }

  const months = (Number(date.slice(0, 4)) - Number(seriesStart.slice(0, 4))) * 12
    + (Number(date.slice(5, 7)) - Number(seriesStart.slice(5, 7)));
  if (months < 0 || months % rrule.interval !== 0) return false;
  if (!rrule.byday.length) return date.slice(8) === seriesStart.slice(8);
  return monthlyBydayHits(seriesStart, date, rrule.byday).includes(Number(date.slice(8)));
}

function monthlyBydayHits(seriesStart: string, date: string, byday: { ord: number | null; dow: number }[]): number[] {
  const [y, m] = date.split('-').map(Number);
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const prefix = date.slice(0, 7);
  const hitsByDow = new Map<number, number[]>();
  for (let d = 1; d <= daysInMonth; d += 1) {
    const dow = weekdayOf(`${prefix}-${String(d).padStart(2, '0')}`);
    const list = hitsByDow.get(dow) ?? [];
    list.push(d);
    hitsByDow.set(dow, list);
  }
  const out: number[] = [];
  for (const b of byday) {
    const list = hitsByDow.get(b.dow) ?? [];
    if (b.ord === null) out.push(...list);
    else {
      const idx = b.ord > 0 ? b.ord - 1 : list.length + b.ord;
      if (list[idx] !== undefined) out.push(list[idx]);
    }
  }
  void seriesStart;
  return [...new Set(out)].sort((a, b) => a - b);
}

function countOccurrences(routine: RoutineRow, ctx: RoutineContext, upto: string): number {
  const from = routine.start_date ?? ctx.anchor_date;
  let n = 0;
  for (let i = 0, limit = Math.min(diffDays(from, upto), 3660); i <= limit; i += 1) {
    if (matchesPattern(routine, addDays(from, i), ctx)) n += 1;
  }
  return n;
}

export function expandRoutine(routine: RoutineRow, date: string, ctx: RoutineContext): RoutineInstance | null {
  if (routine.archived_at) return null;
  const from = routine.start_date ?? ctx.anchor_date;
  const to = routine.end_date ?? FAR_FUTURE;
  if (diffDays(from, date) < 0 || diffDays(date, to) < 0) return null;

  const rrule = routine.rrule ? parseRrule(routine.rrule) : null;
  if (rrule?.until && diffDays(date, rrule.until) < 0) return null;

  // 今天这格的「规则意义上的来源日」
  let sourceDate: string | null = null;
  if (matchesPattern(routine, date, ctx)) sourceDate = date;
  else {
    // 改期：挪到哪天就在哪天出现，不再要求那天命中周期规则
    for (const [src, target] of Object.entries(routine.move_dates ?? {})) {
      if (target !== date || !matchesPattern(routine, src, ctx)) continue;
      if (diffDays(from, src) >= 0 && diffDays(src, to) >= 0) sourceDate = src;
      break;
    }
  }
  if (sourceDate === null) return null;
  if ((routine.cancel_dates ?? []).includes(sourceDate)) return null;
  // 来源日今天被挪走了，就不能既在原日出现又在目标日出现
  if (sourceDate === date && routine.move_dates?.[date]) return null;
  if (rrule?.count != null && countOccurrences(routine, ctx, sourceDate) > rrule.count) return null;

  const override = routine.overrides?.[date];
  return {
    routine_id: routine.id,
    date,
    title: override?.title ?? routine.title,
    category: routine.category,
    location: override?.location ?? routine.location,
    start_time: override?.start_time ?? routine.start_time,
    end_time: override?.end_time ?? routine.end_time,
    color: routine.color,
    locked: routine.locked,
    moved_from: sourceDate === date ? null : sourceDate,
    overridden: Boolean(override),
    pattern_label: describePattern(routine, ctx),
  };
}

export function expandRange(
  routines: RoutineRow[],
  dates: string[],
  ctx: RoutineContext,
): Map<string, RoutineInstance[]> {
  const map = new Map<string, RoutineInstance[]>();
  for (const date of dates) {
    const list: RoutineInstance[] = [];
    for (const routine of routines) {
      const inst = expandRoutine(routine, date, ctx);
      if (inst) list.push(inst);
    }
    list.sort((a, b) => parseHM(a.start_time) - parseHM(b.start_time) || a.title.localeCompare(b.title, 'zh'));
    map.set(date, list);
  }
  return map;
}

/** 同一天两条实例时间重叠 → 允许保存但标橙（PRD §4.1 冲突检测）。跨午夜的班次按当日时段算。 */
export function findCollisions(instances: RoutineInstance[]): Set<string> {
  const hit = new Set<string>();
  const sorted = [...instances].sort((a, b) => parseHM(a.start_time) - parseHM(b.start_time));
  for (let i = 0; i < sorted.length; i += 1) {
    for (let j = i + 1; j < sorted.length; j += 1) {
      const a = sorted[i];
      const b = sorted[j];
      if (parseHM(b.start_time) < Math.min(parseHM(a.end_time), parseHM(b.end_time))) {
        hit.add(a.routine_id);
        hit.add(b.routine_id);
      }
    }
  }
  return hit;
}

/** 底图块上的文字编码：每周 1·3·5（单周）／每 4 周 MO-FR／每月第 2 个周二（design §4.2 三重编码）。 */
export function describePattern(routine: RoutineRow, ctx: RoutineContext): string {
  if (isSingleDayRoutine(routine)) return '仅 ' + routine.start_date;
  const rrule = routine.rrule ? parseRrule(routine.rrule) : null;
  if (rrule) {
    const dowLabel = (b: { ord: number | null; dow: number }) =>
      b.ord === null ? NUM_TO_DOW[b.dow] : `${b.ord > 0 ? `第${b.ord}个` : '末个'}${NUM_TO_DOW[b.dow]}`;
    if (rrule.freq === 'DAILY') {
      const cyc = dayCycleOf(routine.rrule);
      // work=1 就是「每 interval 天一次」，隔天＝每 2 天；只有连做多天才说"连做 X 休 Y"
      if (!cyc || cyc.work === 1) return rrule.interval === 1 ? '每天' : `每 ${rrule.interval} 天`;
      return `连做 ${cyc.work} 天休 ${cyc.rest} 天`;
    }
    if (rrule.freq === 'WEEKLY') {
      const step = rrule.interval === 1 ? '每周' : `每 ${rrule.interval} 周`;
      const days = rrule.byday.length ? rrule.byday.map(dowLabel).join('、') : NUM_TO_DOW[weekdayOf(routine.start_date ?? ctx.anchor_date)];
      return `${step} ${days}`;
    }
    return `${rrule.interval === 1 ? '每月' : `每 ${rrule.interval} 个月`}${rrule.byday.length ? ` ${rrule.byday.map(dowLabel).join('、')}` : ` ${Number(seriesDay(routine, ctx))} 日`}`;
  }
  const parity: Record<Parity, string> = { all: '', odd: '（单周）', even: '（双周）' };
  return `每周 ${weekdayLabel(routine.weekdays)}${parity[routine.week_parity]}`;
}

function seriesDay(routine: RoutineRow, ctx: RoutineContext): string {
  return (routine.start_date ?? ctx.anchor_date).slice(8);
}

export function instanceMinutes(inst: RoutineInstance): number {
  const s = parseHM(inst.start_time);
  const e = parseHM(inst.end_time);
  return e > s ? e - s : e + 1440 - s;
}
