import { addDays, parseHM, toHM } from './date';
import { parseQuick, relativePlan } from './quicklog';

export type Range = { start: number; end: number };
export type Busy = Range & { id: string; title: string; point?: boolean };
export type EntryMode = 'plan' | 'log' | 'timer';
export const snap = (minute: number) => Math.round(minute / 15) * 15;
export const minutesInBook = (m: number, cut: number) => m < cut * 60 ? m + 1440 : m;
export const duration = (from: number, to: number) => to > from ? to - from : to + 1440 - from;
export const overlaps = (a: Range, b: Range) => Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));

// 开始点不占用虚构的分钟数，只有落在 [start, end) 内才算冲突。
export function conflictsWith(span: Range, b: Busy) {
  return b.point ? span.start <= b.start && b.start < span.end : overlaps(span, b) > 0;
}

export function stepRange(start: string, end: string | null, delta: number, cut: number) {
  const from = minutesInBook(parseHM(start), cut) + delta;
  const to = end ? from + duration(parseHM(start), parseHM(end)) : null;
  const limit = cut * 60 + 1440;
  if (from < cut * 60 || from >= limit || to != null && to > limit) return null;
  return { start_time: toHM(from), end_time: to == null ? null : toHM(to) };
}

export function freeRanges(blocks: readonly Range[], start: number, end: number): Range[] {
  const gaps: Range[] = [];
  let from = start;
  for (const b of [...blocks].sort((a, b) => a.start - b.start)) {
    if (b.start >= end) break;
    if (b.start > from) gaps.push({ start: from, end: b.start });
    from = Math.max(from, b.end);
  }
  if (from < end) gaps.push({ start: from, end });
  return gaps;
}

export function suggestions(blocks: readonly Range[], start: number, end: number, minutes: number) {
  if (minutes < 1) return [];
  const points = new Set(blocks.filter(b => b.start === b.end).map(b => b.start));
  return freeRanges(blocks, start, end).flatMap(g => {
    const earliest = points.has(g.start) ? g.start + 1 : g.start;
    const next = Math.ceil(earliest / 15) * 15;
    const from = next + minutes <= g.end ? next : earliest;
    return from + minutes <= g.end ? [{ start: from, end: from + minutes }] : [];
  }).slice(0, 3);
}

// 整段空白只折叠中部，保留两端可直接点选的刻度。
export function timelineScale(blocks: readonly Range[], cut: number, now: number | null, expanded: boolean) {
  const start = cut * 60, end = start + 1440;
  const folds = expanded ? [] : freeRanges([...blocks, ...(now == null ? [] : [{ start: now - 45, end: now + 45 }])], start, end)
    .flatMap(g => {
      const a = Math.ceil(g.start / 60) * 60, b = Math.floor(g.end / 60) * 60;
      const ranges = [{ start: a, end: Math.min(b, 420) }, { start: Math.max(a, 1380), end: b }];
      const left = Math.max(a, 420), right = Math.min(b, 1380);
      if (right - left >= 360 && right - left < 840) ranges.push({ start: left + 120, end: right - 120 });
      return ranges.filter(f => f.end - f.start >= 120).sort((x, y) => x.start - y.start);
    });
  function offset(m: number) {
    return m - start - folds.reduce((sum, f) => sum + Math.min(1, Math.max(0, (m - f.start) / (f.end - f.start))) * (f.end - f.start - 45), 0);
  }
  function minute(y: number) {
    let m = y + start;
    for (const f of folds) {
      if (m <= f.start) break;
      if (m < f.start + 45) return f.start + (m - f.start) * (f.end - f.start) / 45;
      m += f.end - f.start - 45;
    }
    return Math.max(start, Math.min(end, m));
  }
  return { folds, offset, minute, start, end, height: offset(end) };
}

export function readEntry(text: string, date: string, wall: string, now: number, cut: number, mode: EntryMode) {
  const relative = mode === 'plan' && relativePlan(text, wall, now, cut);
  if (relative) return relative;
  const normalized = text.replace(/睡前/, '夜里').replace(/半小时(?!后)/g, '30分钟');
  const parsed = parseQuick(normalized, now, wall, wall);
  const recent = mode === 'log' && /^刚[才刚]/.test(text.trim()) && parsed.minutes != null;
  const start = recent ? (now - parsed.minutes! + 1440) % 1440 : parsed.start_min;
  const explicit = parsed.day_offset != null;
  const due = parsed.due_offset != null ? addDays(wall, parsed.due_offset) : null;
  const target = recent ? addDays(wall, Math.floor((now - parsed.minutes! - cut * 60) / 1440))
    : explicit ? addDays(wall, parsed.day_offset! - (start != null && start < cut * 60 ? 1 : 0)) : date;
  return { title: (recent ? parsed.text.replace(/^刚[才刚]/, '') : parsed.text || text).trim(),
    date: target, start, minutes: parsed.minutes, window: parsed.window,
    due, deadline: !!due && !explicit && start == null && (!parsed.window || parsed.window.label === parsed.due_raw) };
}

export function clockRange(start: string, end: string, cut: number) {
  const from = minutesInBook(parseHM(start), cut);
  return { start: from, end: from + duration(parseHM(start), parseHM(end)) };
}
export const rangeLabel = (r: Range) => toHM(r.start) + '–' + toHM(r.end);
