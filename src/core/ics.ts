/**
 * ICS 导入（PRD §4.1 录入路径 ③、§4.3 实录路径 ③ 的日历回灌）。
 * 只做「文本 → 周期规则」的翻译，不写库：导入必须先被用户看见（ImportPreview），
 * 因为日历里通常混着私人事件，悄悄落库是最糟的默认。
 */
import type { Parity, RoutineCategory, RoutineContext, RoutineInstance, RoutineRow } from '../types';
import { addDays, diffDays, isValidDate, isoFromParts, rangeDates, weekdayOf } from './date';
import { expandRoutine, isSingleDayRoutine, parseRrule } from './routine';

const DOW_NUM: Record<string, number> = { MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6, SU: 7 };

export interface IcsEvent {
  uid: string;
  title: string;
  date: string;
  start_time: string;
  end_time: string;
  rrule: string | null;
  location: string | null;
  category: RoutineCategory;
  cancel_dates?: string[];
}

/**
 * 往外写（A2）：本产品是本地优先＋静态托管，没有服务端订阅 URL，
 * 所以「导出一个 .ics 交给系统日历」既是多端通道，也是**关着页面时唯一靠得住的提醒通道**
 * ——每个事件都挂 VALARM，响铃这件事交给操作系统，我们不假称 Web Push。
 */
export interface FeedEvent {
  uid: string;
  title: string;
  date: string;
  start_time: string;
  end_time: string;
  rrule?: string | null;
  location?: string | null;
  /** 提前几分钟提醒；null＝不挂 VALARM */
  alarm_min?: number | null;
  note?: string | null;
}

/** 8:00 与 08:00 都得写成 T080000——原来直接砍字符串，个位小时的日期会错一整格 */
const icsStamp = (date: string, hm: string): string => {
  const [h = 0, m = 0] = hm.split(':').map(x => Number(x) || 0);
  const p = (n: number): string => String(Math.max(0, Math.min(23, n))).padStart(2, '0');
  const q = (n: number): string => String(Math.max(0, Math.min(59, n))).padStart(2, '0');
  return date.replace(/-/g, '') + 'T' + p(h) + q(m) + '00';
};
const escText = (s: string): string => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');
const enc = new TextEncoder();

/** RFC 5545 3.1：内容行按**字节**不超过 75，续行以空格开头。中文一条 3 字节，按字符折会超限 */
export function foldLine(line: string): string {
  if (enc.encode(line).length <= 75) return line;
  const out: string[] = [];
  let cur = '';
  let bytes = 0;
  for (const ch of line) {
    const b = enc.encode(ch).length;
    const limit = out.length === 0 ? 75 : 74;              // 续行前面还有一个空格占 1 字节
    if (bytes + b > limit) { out.push(cur); cur = ' ' + ch; bytes = 1 + b; } else { cur += ch; bytes += b; }
  }
  if (cur) out.push(cur);
  return out.join('\r\n');
}

export function buildIcs(events: FeedEvent[], meta: { name?: string; now?: Date } = {}): string {
  const dt = (meta.now ?? new Date()).toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z';
  const lines = [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//DayDiff//plan-actual ledger//CN',
    'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'X-WR-CALNAME:' + escText(meta.name ?? 'DayDiff 计划与实际'),
    'X-WR-TIMEID:local', 'DTSTAMP:' + dt,
  ];
  for (const e of events) {
    lines.push('BEGIN:VEVENT');
    lines.push('UID:' + e.uid);
    lines.push('DTSTAMP:' + dt);
    lines.push('DTSTART:' + icsStamp(e.date, e.start_time));
    const start = icsStamp(e.date, e.start_time);
    const end = icsStamp(e.date, e.end_time);
    lines.push('DTEND:' + (end <= start ? icsStamp(addDays(e.date, 1), e.end_time) : end));
    lines.push('SUMMARY:' + escText(e.title));
    if (e.location) lines.push('LOCATION:' + escText(e.location));
    if (e.rrule) lines.push('RRULE:' + e.rrule.replace(/^RRULE:/, ''));
    if (e.note) lines.push('DESCRIPTION:' + escText(e.note));
    lines.push('CATEGORIES:' + escText('DayDiff'));
    if (e.alarm_min != null && e.alarm_min > 0) {
      lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:' + escText(e.title + ' 还有 ' + e.alarm_min + ' 分钟'),
        'TRIGGER:-PT' + e.alarm_min + 'M', 'END:VALARM');
    }
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(foldLine).join('\r\n') + '\r\n';
}

/** 周几 → ICS 的两字母 BYDAY（周日开头按 week_starts_on_monday 无所谓，ICS 自己认） */
export const BYDAY = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
export const rruleWeekly = (weekdays: number[], parity: string): string => {
  const by = [...weekdays].sort((a, b) => a - b).map(d => BYDAY[d] ?? 'MO').join(',');
  const interval = parity === 'odd' || parity === 'even' ? ';INTERVAL=2' : '';
  return 'FREQ=WEEKLY' + interval + ';BYDAY=' + by;
};

export interface ImportRow {
  draft: RoutineRow;
  previous?: RoutineRow;
  occurrences: string[];
  /** 新增默认勾，冲突与已有导入的修正由用户勾选，重复置灰。 */
  status: 'new' | 'dup' | 'conflict' | 'update';
  /** 和谁冲突，直接写进标题行：用户看到「与 高数B 08:00–09:40 重叠」才知道要勾哪个 */
  with?: string;
  /** dup 的判定理由要印出来：用户看到「已有同名同时段」才知道该不该再导 */
  why: string;
}

const CATS: [RegExp, RoutineCategory][] = [
  [/上课|课程|lecture|class|seminar|高数|高等数学|数一|数二|线性代数|概率论|英语|体育|物理|化学|电路|马原|毛概|思修|线代|编译原理|操作系统|计算机网络|数据结构|实验|考试/i, 'class'],
  [/组会|例会|会议|meeting|standup/i, 'meeting'],
  [/班|值班|shift|oncall/i, 'shift'],
  [/健身|跑步|晨跑|夜跑|游泳|瑜伽|骑行|gym|run/i, 'habit'],
  [/通勤|地铁|高铁|航班|commute|train|flight/i, 'commute'],
  [/孩子|家长|家庭|接|送|family|kid/i, 'family'],
  [/客户|项目|交付|评审|work|project|client/i, 'work'],
];

const guessCategory = (title: string): RoutineCategory => CATS.find(([re]) => re.test(title))?.[1] ?? 'other';

/** 日历里写的 08:00 就该画在 08:00：带 Z 的按 UTC 解析后再换回本地钟点 */
function stamp(raw: string): { date: string; hm: string } | null {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/.exec(raw.trim());
  if (!m) return null;
  const [, ys, mos, ds, hs, mis, ses, z] = m;
  const [Y, O, D, H, MI, S] = [ys, mos, ds, hs, mis, ses].map(Number);
  if (!isValidDate(isoFromParts(Y, O, D)) || H > 23 || MI > 59 || S > 59) return null;
  const dt = z ? new Date(Date.UTC(Y, O - 1, D, H, MI, S)) : new Date(Y, O - 1, D, H, MI, S);
  return { date: isoFromParts(dt.getFullYear(), dt.getMonth() + 1, dt.getDate()), hm: hmOf(dt.getHours() * 60 + dt.getMinutes()) };
}

const hmOf = (min: number): string => String(Math.floor(min / 60) % 24).padStart(2, '0') + ':' + String(Math.round(min) % 60).padStart(2, '0');
const toMin = (hm: string): number => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3));

function duration(raw: string): number | null {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(raw.trim());
  if (!m) return null;
  const [, d, h, mi] = m;
  const mins = Number(d ?? 0) * 1440 + Number(h ?? 0) * 60 + Number(mi ?? 0);
  return mins > 0 ? mins : null;
}

/** 折行（RFC5545 §3.1 续行以空格开头）与 CRLF 都要吃下，教务系统导出的文件两种都有 */
function unfold(text: string): string[] {
  const flat = text.replace(/\r?\n[ \t]/g, '');
  return flat.split(/\r?\n/).filter(l => l.trim() !== '');
}

export interface RejectedRow { uid: string; title: string; reason: IcsRejectReason; raw: string }
export type IcsRejectReason = 'NO_START' | 'BAD_START' | 'NO_SUMMARY' | 'BAD_END' | 'BAD_RRULE' | 'CANCELLED';

const REASON_LABEL: Record<IcsRejectReason, string> = {
  NO_START: '没有开始时间', BAD_START: '开始时间读不出', NO_SUMMARY: '没有标题',
  BAD_END: '结束时间无效或跨度超过一天', BAD_RRULE: '暂不支持该重复规则', CANCELLED: '原日历已取消',
};
export const reasonLabel = (r: IcsRejectReason): string => REASON_LABEL[r];

function exceptionDate(value: string): string | null {
  const raw = value.trim();
  const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(raw);
  if (!dateOnly) return stamp(raw)?.date ?? null;
  const date = dateOnly.slice(1).join('-');
  return isValidDate(date) ? date : null;
}

/** 一次扫描同时保留事件和拒绝原因，子组件里的提醒字段不参与解析事件本身。 */
export function inspectIcs(text: string): { events: IcsEvent[]; rejected: RejectedRow[] } {
  const events: IcsEvent[] = [];
  const rejected: RejectedRow[] = [];
  const cancelled = new Map<string, string[]>();
  const cancelledSeries = new Set<string>();
  const overrides = new Map<string, { uid: string; date: string }>();
  let ev: Map<string, string[]> | null = null;
  let depth = 0;

  function readEvent(fields: Map<string, string[]>) {
    const field = (name: string) => fields.get(name)?.[0] ?? '';
    const uid = field('UID').trim();
    const original = exceptionDate(field('RECURRENCE-ID'));
    const summary = fields.has('SUMMARY') ? field('SUMMARY').trim() : '未命名日程';
    const raw = field('DTSTART');
    const reject = (reason: IcsRejectReason) => rejected.push({ uid, title: summary || '（无标题）', reason, raw });
    if (field('STATUS').trim().toUpperCase() === 'CANCELLED') {
      if (uid && original) {
        const dates = cancelled.get(uid) ?? [];
        dates.push(original);
        cancelled.set(uid, dates);
      } else {
        if (uid && !field('RECURRENCE-ID')) cancelledSeries.add(uid);
        reject('CANCELLED');
      }
      return;
    }
    if (!raw) { reject('NO_START'); return; }
    const start = stamp(raw);
    if (!start) { reject('BAD_START'); return; }
    if (!summary) { reject('NO_SUMMARY'); return; }
    const rrule = field('RRULE').trim().replace(/^RRULE:/i, '') || null;
    const rule = rrule ? parseRrule(rrule) : null;
    if (rrule && (!rule || (rule.until && !isValidDate(rule.until)))) { reject('BAD_RRULE'); return; }
    const rawEnd = field('DTEND');
    const end = rawEnd ? stamp(rawEnd) : null;
    const mins = end
      ? diffDays(start.date, end.date) * 1440 + toMin(end.hm) - toMin(start.hm)
      : duration(field('DURATION')) ?? 60;
    if ((rawEnd && !end) || mins < 0 || mins >= 1440) { reject('BAD_END'); return; }
    const eventUid = uid && original ? uid + '#occurrence:' + original : uid;
    if (uid && original) overrides.set(eventUid, { uid, date: original });
    events.push({
      uid: eventUid, title: summary, date: start.date, start_time: start.hm, end_time: hmOf(toMin(start.hm) + Math.max(5, mins)),
      rrule: original ? null : rrule, location: field('LOCATION').trim() || null, category: guessCategory(summary),
      cancel_dates: (fields.get('EXDATE') ?? []).flatMap(line => line.split(',')).map(exceptionDate).filter(date => date != null),
    });
  }

  for (const line of unfold(text)) {
    const part = line.trim();
    if (part === 'BEGIN:VEVENT') { ev = new Map(); depth = 0; continue; }
    if (part === 'END:VEVENT') {
      if (ev) readEvent(ev);
      ev = null;
      continue;
    }
    if (!ev) continue;
    if (part.startsWith('BEGIN:')) { depth++; continue; }
    if (part.startsWith('END:')) { depth = Math.max(0, depth - 1); continue; }
    if (depth) continue;
    const m = /^([A-Z-]+)(?:;[^:]*)?:(.*)$/i.exec(part);
    if (!m) continue;
    const key = m[1].toUpperCase();
    const values = ev.get(key) ?? [];
    values.push(m[2]);
    ev.set(key, values);
  }
  const kept = events.flatMap(event => {
    const original = overrides.get(event.uid);
    if (original && (cancelledSeries.has(original.uid) || cancelled.get(original.uid)?.includes(original.date))) return [];
    const moved = event.rrule ? [...overrides.values()].filter(entry => entry.uid === event.uid).map(entry => entry.date) : [];
    const dates = [...new Set([...(event.cancel_dates ?? []), ...(cancelled.get(event.uid) ?? []), ...moved])].sort();
    if (cancelledSeries.has(event.uid) || (!event.rrule && dates.includes(event.date))) {
      rejected.push({ uid: event.uid, title: event.title, reason: 'CANCELLED', raw: event.date });
      return [];
    }
    return [{ ...event, cancel_dates: dates }];
  });
  return { events: kept, rejected };
}

export const parseIcs = (text: string): IcsEvent[] => inspectIcs(text).events;
export const auditIcs = (text: string): RejectedRow[] => inspectIcs(text).rejected;

/** RRULE 的 BYDAY 优先，其次「起算日那个周几」；INTERVAL=2 翻译成单/双周，让用户在表单里看得懂 */
function patternOf(rrule: string | null, date: string): { weekdays: number[]; parity: Parity; week: number } {
  const parts = Object.fromEntries((rrule ?? '').split(';').filter(Boolean).map(p => {
    const [k, v] = p.split('=');
    return [k, v];
  }));
  const dow = (parts.BYDAY ?? '').split(',').map(t => DOW_NUM[t.replace(/^[+-]?\d+/, '').trim()] ?? 0).filter(Boolean);
  const weekdays = dow.length ? dow : [Number(weekdayOf(date))];
  const interval = Number(parts.INTERVAL ?? 1) || 1;
  return { weekdays, parity: interval === 2 ? 'odd' : 'all', week: interval };
}

const nowIso = () => new Date().toISOString();
const nid = (k: string) => k + Math.random().toString(36).slice(2, 7);

export function eventToDraft(e: IcsEvent, weeks: number): RoutineRow {
  const p = patternOf(e.rrule, e.date);
  return {
    id: nid('r_'), title: e.title, category: e.category, location: e.location,
    weekdays: p.weekdays, week_parity: p.parity, rrule: e.rrule,
    start_time: e.start_time, end_time: e.end_time,
    start_date: e.date, end_date: e.rrule ? addDays(e.date, weeks * 7) : e.date,
    cancel_dates: e.cancel_dates ?? [], move_dates: {}, overrides: {}, color: null, locked: 0,
    preset_id: null, source: 'ics', external_id: e.uid || null, archived_at: null,
    created_at: nowIso(), updated_at: nowIso(),
  };
}

function keyOf(row: RoutineRow): string {
  const dateKey = isSingleDayRoutine(row) ? row.start_date : [...row.weekdays].sort((a, b) => a - b).join(',');
  return JSON.stringify([row.title.replace(/\s+/g, ''), row.start_time, dateKey]);
}

function repairImported(existing: RoutineRow, incoming: RoutineRow): RoutineRow | null {
  if (isSingleDayRoutine(incoming) && !existing.rrule && !isSingleDayRoutine(existing)) {
    return { ...existing, start_date: incoming.start_date, end_date: incoming.end_date,
      weekdays: incoming.weekdays, week_parity: 'all', updated_at: incoming.updated_at };
  }
  if (!incoming.rrule || existing.rrule !== incoming.rrule || existing.start_date !== incoming.start_date) return null;
  const dates = new Set(existing.cancel_dates ?? []);
  const missing = incoming.cancel_dates.filter(date => !dates.has(date));
  return missing.length ? { ...existing, cancel_dates: [...dates, ...missing].sort(), updated_at: incoming.updated_at } : null;
}

const timeEnd = (start: string, end: string): number => toMin(end) + (toMin(end) <= toMin(start) ? 1440 : 0);
function overlaps(a: Pick<RoutineInstance, 'start_time' | 'end_time'>, b: Pick<RoutineInstance, 'start_time' | 'end_time'>): boolean {
  return toMin(a.start_time) < timeEnd(b.start_time, b.end_time) && toMin(b.start_time) < timeEnd(a.start_time, a.end_time);
}

function clash(instances: RoutineInstance[], other: RoutineRow, ctx: RoutineContext): RoutineInstance | undefined {
  if (!overlaps(instances[0], other) && !Object.keys(other.overrides ?? {}).length) return;
  for (const instance of instances) {
    const hit = expandRoutine(other, instance.date, ctx);
    if (hit && overlaps(instance, hit)) return hit;
  }
}

function occurrencesOf(draft: RoutineRow, ctx: RoutineContext): RoutineInstance[] {
  const start = draft.start_date ?? ctx.anchor_date;
  const horizon = addDays(start, 370);
  const end = draft.end_date && draft.end_date < horizon ? draft.end_date : horizon;
  return rangeDates(start, end).flatMap(date => expandRoutine(draft, date, ctx) ?? []);
}

export function previewImport(events: IcsEvent[], existing: RoutineRow[], ctx: RoutineContext, weeks = 20): ImportRow[] {
  const active = existing.filter(row => !row.archived_at);
  const have = new Set(active.map(keyOf));
  const byUid = new Map(active.filter(row => row.source === 'ics' && row.external_id).map(row => [row.external_id, row]));
  const seen = new Set<string>();
  const seenUids = new Set<string>();
  const drafts: RoutineRow[] = [];
  return events.map(e => {
    const incoming = eventToDraft(e, weeks);
    const uid = incoming.external_id;
    const k = keyOf(incoming);
    const previous = uid ? byUid.get(uid) : undefined;
    const inBatch = seen.has(k) || (uid != null && seenUids.has(uid));
    seen.add(k);
    if (uid) seenUids.add(uid);
    const repair = previous && !inBatch ? repairImported(previous, incoming) : null;
    const draft = repair ?? incoming;
    const instances = occurrencesOf(draft, ctx);
    const occurrences = instances.slice(0, 3).map(instance => instance.date);
    if (repair && previous) {
      return { draft, previous, occurrences, status: 'update', why: isSingleDayRoutine(repair) ? '可修正为单次日程' : '可补上取消日期' };
    }
    if (previous || have.has(k) || inBatch) {
      return { draft, occurrences, status: 'dup', why: previous ? '已从此日历导入' : have.has(k) ? '库里已有同名同时段的日常' : '本批里重复出现' };
    }
    let against: RoutineInstance | undefined;
    if (instances.length) {
      for (const other of [...active, ...drafts]) {
        against = clash(instances, other, ctx);
        if (against) break;
      }
    }
    drafts.push(draft);
    if (against) {
      return { draft, occurrences, status: 'conflict', with: against.title + ' ' + against.start_time + '–' + against.end_time,
        why: against.date + ' 与 ' + against.title + ' 的时段重叠' };
    }
    return { draft, occurrences, status: 'new', why: '新增' };
  });
}
