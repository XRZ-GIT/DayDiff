/**
 * 日期与时轴几何的唯一来源。
 * 承自 rike/web 既有的 date.js（别的 worker 产出），此处只做类型化，语义一字未改。
 * 日切固定在 04:00：4 点前的记录归前一天（PRD §3.2-5）。
 */
export const MINUTES_PER_DAY = 1440;

const HM_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface Span {
  start: number;
  end: number;
  minutes: number;
}

export function parseHM(value: string): number {
  const match = HM_RE.exec(String(value ?? '').trim());
  if (!match) throw new Error(`时间需为 HH:MM：${value}`);
  return Number(match[1]) * 60 + Number(match[2]);
}

export function toHM(totalMinutes: number): string {
  const wrapped = normalizeMinute(totalMinutes);
  const h = Math.floor(wrapped / 60);
  const m = wrapped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function clockLabel(totalMinutes: number): string {
  const wrapped = normalizeMinute(totalMinutes);
  const dayShift = Math.floor(totalMinutes / MINUTES_PER_DAY);
  const suffix = dayShift > 0 ? ' +1d' : '';
  return toHM(wrapped) + suffix;
}

export function normalizeMinute(totalMinutes: number): number {
  return ((Math.round(totalMinutes) % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
}

/** 4h10m / 40min —— 时长一律这个格式，不写 4.17h 也不写 250 分钟（design §4.3）。 */
export function formatDuration(minutes: number): string {
  const total = Math.max(0, Math.round(minutes));
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (!h) return `${m}min`;
  return m ? `${h}h${m}m` : `${h}h`;
}

export function isValidDate(value: string): boolean {
  const match = DATE_RE.exec(String(value ?? ''));
  if (!match) return false;
  const y = Number(match[1]);
  const mo = Number(match[2]);
  const d = Number(match[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const probe = new Date(Date.UTC(y, mo - 1, d));
  return probe.getUTCFullYear() === y && probe.getUTCMonth() === mo - 1 && probe.getUTCDate() === d;
}

export function assertDate(value: string, label = 'date'): string {
  if (!isValidDate(value)) throw new Error(`${label} 需为 YYYY-MM-DD：${value}`);
  return value;
}

export function epochDay(date: string): number {
  const [y, m, d] = assertDate(date).split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 86400000);
}

export function fromEpochDay(count: number): string {
  const d = new Date(count * 86400000);
  return isoFromParts(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

export function isoFromParts(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function addDays(date: string, amount: number): string {
  return fromEpochDay(epochDay(date) + amount);
}

export function diffDays(from: string, to: string): number {
  return epochDay(to) - epochDay(from);
}

export function localISODate(date: Date = new Date()): string {
  return isoFromParts(date.getFullYear(), date.getMonth() + 1, date.getDate());
}

export function todayISO(now: Date = new Date()): string {
  return localISODate(now);
}

export function parseLocalInstant(value: string | Date): Date {
  if (value instanceof Date) return value;
  const text = String(value ?? '');
  const local = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (local) {
    return new Date(
      Number(local[1]),
      Number(local[2]) - 1,
      Number(local[3]),
      Number(local[4]),
      Number(local[5]),
      Number(local[6] ?? 0),
    );
  }
  const d = new Date(text);
  if (Number.isNaN(d.getTime())) throw new Error(`无法解析时间：${value}`);
  return d;
}

export function nowMinutes(now: Date = new Date()): number {
  return now.getHours() * 60 + now.getMinutes();
}

export function canReviewLedger(date: string, now = new Date()): boolean {
  const wall = localISODate(now);
  return date < wall || (date === wall && nowMinutes(now) >= 18 * 60);
}

export function weekdayOf(date: string): number {
  const day = new Date(`${assertDate(date)}T12:00:00`).getDay();
  return day === 0 ? 7 : day;
}

export function weekStart(date: string, weekStartsOnMonday = true): string {
  const shift = weekdayOf(date) - 1;
  return weekStartsOnMonday ? addDays(date, -shift) : addDays(date, -((shift + 1) % 7));
}

export function semesterWeek(date: string, semesterStart: string, weekStartsOnMonday = true): number {
  const anchor = weekStart(semesterStart, weekStartsOnMonday);
  const start = weekStart(date, weekStartsOnMonday);
  return Math.floor(diffDays(anchor, start) / 7) + 1;
}

export function parityOf(week: number): 'odd' | 'even' {
  return week % 2 === 1 ? 'odd' : 'even';
}

export function parityMatches(parity: string, week: number): boolean {
  if (parity === 'all' || !parity) return true;
  return parity === parityOf(week);
}

export function weekDates(date: string, weekStartsOnMonday = true): string[] {
  const anchor = weekStart(date, weekStartsOnMonday);
  return Array.from({ length: 7 }, (_, index) => addDays(anchor, index));
}

export const monthStart = (date: string): string => date.slice(0, 7) + '-01';
export const yearStart = (date: string): string => date.slice(0, 4) + '-01-01';

/** 按月加减：日号超出当月天数就退回该月最后一天（1/31 加一个月是 2/28，不是 3/3） */
export function addMonths(date: string, amount: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const first = new Date(y, m - 1 + amount, 1);
  const lastDay = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  return isoFromParts(first.getFullYear(), first.getMonth() + 1, Math.min(d, lastDay));
}

/** 某一档的桶起点：日就是自己、周退到周一、月退到 1 号、年退到 1/1 */
export const bucketStartFor = (scope: string, date: string, monday = true): string =>
  scope === 'day' ? date : scope === 'week' ? weekStart(date, monday) : scope === 'month' ? monthStart(date) : yearStart(date);

export function rangeDates(from: string, to: string): string[] {
  assertDate(from, 'from');
  assertDate(to, 'to');
  const out: string[] = [];
  for (let i = 0; i <= diffDays(from, to); i += 1) out.push(addDays(from, i));
  return out;
}

export function dayKeyFor(instant: string | Date, cutHour = 4): string {
  const date = instant instanceof Date ? instant : parseLocalInstant(instant);
  const today = localISODate(date);
  return date.getHours() < cutHour ? addDays(today, -1) : today;
}

/** 把「一天」的起点从 00:00 挪到日切点，夜里的 02:00 落在本账本日的末尾之前。 */
export function offsetOfMinute(minuteOfDay: number, cutHour = 4): number {
  const cut = cutHour * 60;
  const value = normalizeMinute(minuteOfDay);
  return value < cut ? value + MINUTES_PER_DAY - cut : value - cut;
}

export function minuteOfOffset(offset: number, cutHour = 4): number {
  return normalizeMinute(offset + cutHour * 60);
}

export function spanOf(record: { start_time: string; end_time: string }, cutHour = 4): Span {
  const start = offsetOfMinute(parseHM(record.start_time), cutHour);
  const rawEnd = offsetOfMinute(parseHM(record.end_time), cutHour);
  const end = rawEnd <= start ? rawEnd + MINUTES_PER_DAY : rawEnd;
  return { start, end, minutes: Math.max(0, end - start) };
}

/** 账本内偏移换回实际本地钟点，包含跨零点、跨日切的排期。 */
export function ledgerClockAt(date: string, offset: number, cutHour: number): Date {
  const result = new Date(date + 'T00:00:00');
  result.setMinutes(offset + cutHour * 60);
  return result;
}

export function overlapMinutes(a: Span, b: Span): number {
  return Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
}

export function overlapRatio(a: Span, b: Span): number {
  const shorter = Math.min(a.end - a.start, b.end - b.start);
  if (shorter <= 0) return 0;
  return overlapMinutes(a, b) / shorter;
}

export function mergeSpans(spans: Span[]): { start: number; end: number }[] {
  const sorted = [...spans].filter((s) => s.end > s.start).sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: { start: number; end: number }[] = [];
  for (const span of sorted) {
    const last = merged[merged.length - 1];
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ start: span.start, end: span.end });
  }
  return merged;
}

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function round(value: number, digits = 0): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function compareText(a: string, b: string): number {
  return String(a ?? '').localeCompare(String(b ?? ''), 'zh-Hans-CN', { numeric: true });
}

/** 1·3·5 这种周期简写，用于底图块的文字编码（design §4.2 三重编码）。 */
export function weekdayLabel(weekdays: number[]): string {
  return [...weekdays].sort((a, b) => a - b).join('·');
}

/** 往前最多排这么多天：再远就不是「安排」，是许愿 */
export const PLAN_AHEAD_DAYS = 30;

const WD = '一二三四五六日';

/**
 * 相对说法优先于日期：人要排明天的事，脑子里想的是「明天」而不是 11-25（PRD §5 今日页）。
 * 超出 ±2 天回到「周X」，再远才补上日期，免得连着排一周时七个「周三」分不清。
 */
export function dayLabel(date: string, ref: string = todayISO()): string {
  const d = diffDays(ref, date);
  if (d === 0) return '今天';
  if (d === 1) return '明天';
  if (d === 2) return '后天';
  if (d === -1) return '昨天';
  if (d === -2) return '前天';
  const wd = '周' + WD[weekdayOf(date) - 1];
  return Math.abs(d) > 7 ? wd + ' ' + date.slice(5).replace('-', '/') : wd;
}

/**
 * 账本日（日切点之前还归前一天的那本）在话里叫什么。
 * 0–日切点这段它既不是「今天」（墙上已是次日）也不是「昨天」（这本账还开着），所以给它一个专名。
 */
export const OVERNIGHT = '今晚';

/**
 * 给人说的相对词：过零点先跟墙上日历走（次日就是今天），还没结的那本账叫「今晚」。
 * 拿账本日当锚，过零点后次日那格会被叫成「明天」，用户看着手机日期只当 app 算错了时间（用户 11-26）。
 * `wall` 是墙上今天：种子/夹具把账本日钉在别处时两个锚要一起钉住，否则演示那天会被说成「前天」。
 */
export function dayWord(date: string, ledger?: string | null, wall?: string): string {
  const cal = wall ?? todayISO();
  const book = ledger ?? cal;
  if (book !== cal && date === book) return OVERNIGHT;
  return dayLabel(date, cal);
}
