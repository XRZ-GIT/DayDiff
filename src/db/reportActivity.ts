import type { Bucket, DiffItem, LogEntryRow, RoutineContext, RoutineRow, TaskRow } from '../types';
import { returnState } from './returnState';
import { addDays, diffDays, formatDuration, localISODate, parseHM, rangeDates, toHM, weekdayOf } from '../core/date';
import { median, normalize } from '../core/normalize';
import { completionRate } from '../core/reconcile';
import { expandRoutine } from '../core/routine';
import { all, byIndex, transact } from './db';
import { rangeReports, reportItems } from './diff';
import { aspectLabels } from './insight';

export type ActivityRow = DiffItem & { date: string };
export const DONE_RESULTS: readonly Bucket[] = ['done', 'overrun', 'early'];
const GROUP_PREFIX = 'report_group:';
const SEPARATE_GROUP = '\u0000';
export const GROUP_LIMIT = 36;

export async function saveActivityGroup(titles: readonly string[], label: string, separate = false): Promise<() => Promise<void>> {
  const keys = [...new Set(titles.map(normalize).filter(Boolean))].map(title => GROUP_PREFIX + title);
  const value = separate ? SEPARATE_GROUP : label.trim().slice(0, GROUP_LIMIT);
  const before = await transact(['setting'], 'readwrite', async tx => {
    const store = tx.objectStore('setting');
    const rows = await Promise.all(keys.map(key => store.get(key)));
    for (const key of keys) {
      if (value) await store.put({ key, value });
      else await store.delete(key);
    }
    return rows;
  });
  return () => transact(['setting'], 'readwrite', async tx => {
    const store = tx.objectStore('setting');
    for (const [i, key] of keys.entries()) {
      if (((await store.get(key))?.value ?? '') !== value) continue;
      if (before[i]) await store.put(before[i]!);
      else await store.delete(key);
    }
  });
}

export interface DayActivity {
  date: string;
  settled: boolean;
  plan: number;
  done: number;
  unknown: number;
}

export interface PeriodScore {
  rate: number | null;
  settled: number;
  days: number;
}

export async function periodScore(start: string, end: string): Promise<PeriodScore> {
  const snapshots = (await rangeReports(start, end)).filter(row => row.confirmed_at);
  const metrics = snapshots.map(row => reportItems(row).metrics);
  const [planned, done, own, decided] = metrics.reduce(([p, d, o, s], day) => [
    p + day.item_planned_cnt, d + day.item_done_cnt, o + day.item_own_cnt, s + day.item_settled_cnt,
  ], [0, 0, 0, 0]);
  const rate = snapshots.some(row => row.needs_recompute) ? null
    : completionRate(planned, done, own ? decided / own : null, metrics.some(day => day.actual_min > 0 || day.score_gate === 'ok'));
  return { rate, settled: snapshots.length, days: Math.max(0, diffDays(start, end) + 1) };
}

export interface TaskHistory {
  title: string;
  rows: ActivityRow[];
  planned: number;
  done: number;
  shifted: number;
  partial: number;
  missed: number;
  dropped: number;
  unknown: number;
  excluded: number;
  missedMin: number;
}

export function taskHistory(rows: readonly ActivityRow[]): TaskHistory[] {
  const grouped = new Map<string, TaskHistory>();
  for (const row of rows) {
    if (!row.plan_slot_id || !row.task_id) continue;
    const key = row.task_id;
    const item = grouped.get(key) ?? {
      title: row.title, rows: [], planned: 0, done: 0, shifted: 0, partial: 0, missed: 0, dropped: 0, unknown: 0, excluded: 0, missedMin: 0,
    };
    item.rows.push(row);
    item.planned++;
    if (DONE_RESULTS.includes(row.bucket)) item.done++;
    if (row.bucket === 'unknown' || row.bucket === 'excluded') item[row.bucket]++;
    if (row.bucket === 'shifted' || row.bucket === 'partial' || row.bucket === 'missed' || row.bucket === 'dropped') {
      item[row.bucket]++;
      if (row.bucket !== 'shifted') item.missedMin += Math.max(0, row.planned_min - row.actual_min);
    }
    grouped.set(key, item);
  }
  return [...grouped.values()].filter(item => item.shifted + item.partial + item.missed + item.dropped > 0)
    .sort((a, b) => b.shifted - a.shifted || b.missedMin - a.missedMin || b.missed + b.dropped - a.missed - a.dropped);
}

interface Occurrence {
  date: string;
  rows: ActivityRow[];
  minutes: number;
  unplanned: boolean;
  start: number | null;
}

export interface ActivityPattern {
  title: string;
  rhythm: 'rare' | 'frequent' | 'periodic' | 'undecided';
  days: number;
  occurrences: number;
  minutes: number;
  typical: number | null;
  unplanned: number;
  cycle: { everyWeeks: number; weekday: number; lastDate: string; start: string | null; minutes: number | null } | null;
  rows: ActivityRow[];
}

function activityPatterns(rows: readonly ActivityRow[], past: readonly ActivityRow[], tasks: readonly TaskRow[],
  logs: ReadonlyMap<string, LogEntryRow>, routineTitles: ReadonlySet<string>): ActivityPattern[] {
  const parents = new Map(tasks.filter(row => row.parent_id).map(row => [row.id, row.parent_id!]));
  const titles = new Map(tasks.map(row => [row.id, row.title]));
  function rootOf(id: string | null): string | null {
    const seen = new Set<string>();
    while (id && !seen.has(id)) {
      seen.add(id);
      const parent = parents.get(id);
      if (!parent) break;
      id = parent;
    }
    return id;
  }
  const titleOf = (row: ActivityRow) => {
    const root = rootOf(row.task_id);
    return (root && root !== row.task_id ? titles.get(root) : null) || row.title;
  };
  const datesByName = new Map<string, Set<string>>();
  for (const row of past) {
    if (!row.actual_min && !DONE_RESULTS.includes(row.bucket)) continue;
    const name = normalize(titleOf(row));
    const dates = datesByName.get(name) ?? new Set<string>();
    dates.add(row.date);
    datesByName.set(name, dates);
  }
  const groups = new Map<string, { title: string; events: Map<string, Occurrence> }>();
  for (const row of rows) {
    if (!row.actual_min && !DONE_RESULTS.includes(row.bucket)) continue;
    const root = rootOf(row.task_id);
    const title = titleOf(row);
    const key = normalize(title);
    if (!key) continue;
    const group = groups.get(key) ?? { title, events: new Map<string, Occurrence>() };
    const eventKey = row.date + '|' + (root ?? row.plan_slot_id ?? row.log_ids[0] ?? String(group.events.size));
    const event = group.events.get(eventKey) ?? { date: row.date, rows: [], minutes: 0, unplanned: true, start: null };
    event.rows.push(row);
    event.minutes += row.actual_min;
    event.unplanned &&= row.bucket === 'unplanned';
    const firstLog = row.log_ids.map(id => logs.get(id)?.start_time).filter((s): s is string => !!s).sort()[0];
    if (firstLog) {
      const start = parseHM(firstLog);
      event.start = event.start == null ? start : Math.min(event.start, start);
    }
    group.events.set(eventKey, event);
    groups.set(key, group);
  }
  return [...groups.values()].map(({ title, events }) => {
    const list = [...events.values()];
    const dates = [...new Set(list.map(event => event.date))].sort();
    const recent = [...(datesByName.get(normalize(title)) ?? [])].sort();
    const last = recent.at(-1);
    const deltas = recent.slice(1).map((date, i) => diffDays(recent[i], date));
    const stable = !!last && !routineTitles.has(normalize(title)) && deltas.length >= 2
      && [7, 14].includes(deltas[0]) && deltas.every(delta => delta === deltas[0]);
    const typical = median(list.map(event => event.minutes).filter(minutes => minutes > 0));
    const clocks = list.flatMap(event => event.start == null ? [] : [event.start]);
    const hour = clocks.length >= 3 && Math.max(...clocks) - Math.min(...clocks) <= 90 ? median(clocks) : null;
    const cycle = stable ? { everyWeeks: deltas[0] / 7, weekday: weekdayOf(last), lastDate: last,
      start: hour == null ? null : toHM(Math.round(hour / 5) * 5), minutes: typical } : null;
    return {
      title, rhythm: cycle ? 'periodic' : dates.length >= 3 ? 'frequent' : list.length <= 2 ? 'rare' : 'undecided',
      days: dates.length, occurrences: list.length,
      minutes: list.reduce((sum, event) => sum + event.minutes, 0), typical, unplanned: list.filter(event => event.unplanned).length,
      cycle, rows: list.flatMap(event => event.rows),
    } satisfies ActivityPattern;
  }).sort((a, b) => b.minutes - a.minutes || b.days - a.days);
}

export interface ActivityGroup {
  label: string;
  plannedMin: number;
  actualMin: number;
  unplannedMin: number;
  rows: ActivityRow[];
}

export interface RoutinePeriod {
  title: string;
  expected: number;
  recorded: number;
  onTime: number;
  moved: number;
  cancelled: number;
  pending: number;
  missed: number;
  excluded: number;
  occurrences: { date: string; status: string }[];
}

export interface ReviewChoice {
  text: string;
  actionText: string;
  rows: ActivityRow[];
  draft: { title: string; minutes: number | null };
  existing?: { date: string; slotId: string; taskId: string | null };
}

export function reviewChoices(patterns: readonly ActivityPattern[], history: readonly TaskHistory[],
  resolvedDates: ReadonlyMap<string, string> = new Map()): ReviewChoice[] {
  const choices: ReviewChoice[] = [];
  for (const pattern of patterns) {
    const samples = pattern.rows.filter(row => row.planned_min > 0 && row.actual_min > 0 && DONE_RESULTS.includes(row.bucket));
    if (new Set(samples.map(row => row.date)).size >= 3) {
      const planned = median(samples.map(row => row.planned_min))!;
      const actual = median(samples.map(row => row.actual_min))!;
      if (Math.abs(actual - planned) >= 10 && Math.abs(actual - planned) / planned >= 0.25) {
        const minutes = Math.round(actual / 5) * 5;
        choices.push({
          text: '「' + pattern.title + '」有 ' + samples.length + ' 次可比较的记录，计划中位数 ' + formatDuration(planned) +
            '，实际中位数 ' + formatDuration(actual) + '。下次可先留 ' + formatDuration(minutes) + '。',
          actionText: '给「' + pattern.title + '」留 ' + formatDuration(minutes),
          rows: samples, draft: { title: pattern.title, minutes },
        });
        continue;
      }
    }
    if (pattern.unplanned >= 3 && pattern.typical != null && pattern.typical >= 5) {
      choices.push({
        text: '「' + pattern.title + '」本期临时处理了 ' + pattern.unplanned + ' 次。可以先留一段时间集中处理。',
        actionText: '留一段时间集中处理「' + pattern.title + '」',
        rows: pattern.rows.filter(row => row.bucket === 'unplanned'),
        draft: { title: pattern.title, minutes: Math.round(pattern.typical / 5) * 5 },
      });
    }
  }
  for (const task of history.filter(item => item.shifted >= 2)) {
    const id = task.rows[0]?.task_id;
    let resolved = id ? resolvedDates.get(id) ?? '' : '';
    for (const row of task.rows) {
      if ((DONE_RESULTS.includes(row.bucket) || row.bucket === 'dropped') && row.date > resolved) resolved = row.date;
    }
    const shifts = task.rows.filter(row => row.bucket === 'shifted' && row.date > resolved);
    if (shifts.length < 2) continue;
    const latest = shifts.reduce((a, b) => a.date >= b.date ? a : b);
    choices.push({
      text: '「' + task.title + '」本期顺延了 ' + shifts.length + ' 次，仍待完成。再安排时可以先核对还有哪一步没准备好。',
      actionText: '核对「' + task.title + '」下一步怎么做',
      rows: shifts,
      draft: { title: task.title, minutes: null },
      ...(latest.plan_slot_id ? { existing: { date: latest.date, slotId: latest.plan_slot_id, taskId: latest.task_id } } : {}),
    });
  }
  return choices.slice(0, 8);
}

async function reviewResolvedDates(history: readonly TaskHistory[], tasks: readonly TaskRow[], end: string, through: string) {
  const ids = new Set(history.filter(task => task.shifted >= 2).flatMap(task => task.rows[0]?.task_id ?? []));
  const resolved = new Map<string, string>();
  if (!ids.size) return resolved;
  const record = (id: string | null, date: string) => {
    if (id && ids.has(id) && date > (resolved.get(id) ?? '')) resolved.set(id, date);
  };
  const [later, rulings] = await Promise.all([
    end < through ? rangeReports(addDays(end, 1), through) : Promise.resolve([]),
    Promise.all([...ids].map(id => byIndex('outcome', 'by_task', id))),
  ]);
  for (const task of tasks) {
    if (task.state === 'done' || task.state === 'dropped') record(task.id, through);
  }
  for (const day of later) {
    if (!day.confirmed_at || day.needs_recompute) continue;
    for (const item of reportItems(day).items) {
      if (DONE_RESULTS.includes(item.bucket) || item.bucket === 'dropped') record(item.task_id, day.date);
    }
  }
  for (const ruling of rulings.flat()) {
    if (ruling.date <= through && ruling.decided_by === 'user' &&
      (ruling.state === 'done' || ruling.state === 'dropped')) record(ruling.task_id, ruling.date);
  }
  return resolved;
}

function routinePeriod(routine: RoutineRow, dates: readonly string[], ctx: RoutineContext, settled: ReadonlySet<string>,
  logged: ReadonlySet<string>, outcomes: ReadonlyMap<string, Bucket>): RoutinePeriod {
  const result: RoutinePeriod = { title: routine.title, expected: 0, recorded: 0, onTime: 0, moved: 0, cancelled: 0, pending: 0, missed: 0, excluded: 0, occurrences: [] };
  const archiveEnd = routine.archived_at && Number.isFinite(Date.parse(routine.archived_at)) ? localISODate(new Date(routine.archived_at)) : null;
  const end_date = archiveEnd && (!routine.end_date || archiveEnd < routine.end_date) ? archiveEnd : routine.end_date;
  const original = { ...routine, archived_at: null, end_date, cancel_dates: [], move_dates: {} };
  const inPeriod = new Set(dates);
  const sources = new Set([...dates, ...Object.keys(routine.move_dates ?? {}).filter(from => inPeriod.has(routine.move_dates[from]))]);
  const claimed = new Set<string>();
  for (const from of [...sources].sort()) {
    if (!expandRoutine(original, from, ctx)) continue;
    if (routine.cancel_dates?.includes(from)) {
      if (inPeriod.has(from)) {
        result.cancelled++;
        result.occurrences.push({ date: from, status: '停开' });
      }
      continue;
    }
    const date = routine.move_dates?.[from] ?? from;
    const moved = date !== from;
    if (moved) result.moved++;
    if (!inPeriod.has(date)) {
      result.occurrences.push({ date: from, status: '改期至 ' + date });
      continue;
    }
    result.expected++;
    const key = routine.id + '|' + date;
    const bucket = claimed.has(date) ? undefined : outcomes.get(key);
    const recorded = !claimed.has(date) && logged.has(key);
    claimed.add(date);
    const done = bucket ? DONE_RESULTS.includes(bucket) : recorded;
    if (recorded) result.recorded++;
    if (!moved && done) result.onTime++;
    if (bucket === 'missed' || bucket === 'partial' || bucket === 'dropped') result.missed++;
    else if (bucket === 'excluded') result.excluded++;
    else if (!settled.has(date) || !done) result.pending++;
    const status = bucket === 'partial' ? '没做完' : bucket === 'missed' || bucket === 'dropped' ? '没完成' : bucket === 'excluded' ? '这次不算'
      : done ? recorded ? '有实录' : '已确认完成' : '待确认';
    result.occurrences.push({ date, status: moved ? '由 ' + from + ' 改期 · ' + status : status });
  }
  return result;
}

export async function loadReportActivity(rows: readonly ActivityRow[], start: string, end: string, settledDates: readonly string[], reviewThrough = end) {
  const window = IDBKeyRange.bound(start, end);
  const [tasks, logs, routines, slots, settings, labels, history, recovery, events, rulings] = await Promise.all([
    all('task'), byIndex('log_entry', 'by_date', window), all('routine'), byIndex('plan_slot', 'by_date', window),
    transact(['setting'], 'readonly', async tx => {
      const store = tx.objectStore('setting');
      const [names, anchor, weekStart] = await Promise.all([
        store.getAll(IDBKeyRange.bound(GROUP_PREFIX, GROUP_PREFIX + '\uffff')), store.get('anchor_date'), store.get('week_starts_on_monday'),
      ]);
      return { names, anchor: anchor?.value, weekStart: weekStart?.value };
    }),
    aspectLabels(),
    rangeReports(addDays(end, -62), end), returnState(), byIndex('constraint_event', 'by_date', window),
    byIndex('outcome', 'by_date_state', IDBKeyRange.bound([start, ''], [end, '\uffff'])),
  ]);
  const settled = new Set(settledDates);
  const logMap = new Map(logs.filter(log => settled.has(log.date)).map(log => [log.id, log]));
  const separateTitles = new Set(settings.names.filter(row => row.value === SEPARATE_GROUP).map(row => row.key.slice(GROUP_PREFIX.length)));
  const groupNames = new Map(settings.names.filter(row => row.value.trim() && row.value !== SEPARATE_GROUP)
    .map(row => [row.key.slice(GROUP_PREFIX.length), row.value]));
  const ctx: RoutineContext = { anchor_date: settings.anchor || start, week_starts_on_monday: settings.weekStart === '0' ? 0 : 1 };
  const routineBySlot = new Map(slots.filter(slot => slot.routine_id).map(slot => [slot.id, slot.routine_id!]));
  const routineFor = (row: ActivityRow) => row.plan_slot_id
    ? routineBySlot.get(row.plan_slot_id) ?? /^base:[^:]+:(.+)$/.exec(row.plan_slot_id)?.[1] : undefined;
  const outcomes = new Map<string, Bucket>();
  const logged = new Set([...logMap.values()].flatMap(row => row.routine_id ? [row.routine_id + '|' + row.date] : []));
  const groups = new Map<string, ActivityGroup>();
  for (const row of rows) {
    const routineId = routineFor(row);
    if (routineId) {
      const key = routineId + '|' + row.date;
      outcomes.set(key, row.bucket);
      if (row.log_ids.length) logged.add(key);
    }
    const label = groupNames.get(normalize(row.title)) ?? (row.aspect_top ? labels.get(row.aspect_top) ?? row.aspect_top : '待归类');
    const key = normalize(label);
    const group = groups.get(key) ?? { label, plannedMin: 0, actualMin: 0, unplannedMin: 0, rows: [] };
    if (row.bucket !== 'excluded') group.plannedMin += row.planned_min;
    group.actualMin += row.actual_min;
    if (row.bucket === 'unplanned') group.unplannedMin += row.actual_min;
    group.rows.push(row);
    groups.set(key, group);
  }
  const dates = rangeDates(start, end);
  const achievements = tasks.flatMap(task => {
    const date = task.deadline_completed_ledger ?? task.deadline_completed_on ?? task.finished_book ?? task.recovered_done_on;
    if (!date || date < start || date > end) return [];
    const label = task.finished_book ? '确认完成' : !task.deadline_completed_on || !task.due_date ? '补记完成'
      : task.deadline_completed_on < task.due_date ? '提前完成' : task.deadline_completed_on > task.due_date ? '逾期完成' : '按时完成';
    return [{ id: task.id, title: task.title, date, label }];
  }).sort((a, b) => b.date.localeCompare(a.date));
  const progress = tasks.flatMap(t=>{
    const entries = (t.progress ?? []).filter(p=>p.date>=start && p.date<=end);
    const amount = entries.reduce((sum,p)=>sum+(p.amount ?? 0),0);
    if (!entries.length) return [];
    return [{id:t.id,title:t.title,count:entries.length,amount,unit:t.target?.unit,dates:entries.map(p=>p.date)}];
  });
  const ledgerEntries = new Set([...logs.map(l => l.date), ...rulings.filter(row => row.decided_by === 'user').map(row => row.date)]);
  const recorded = new Set([...settled, ...ledgerEntries, ...progress.flatMap(p=>p.dates), ...events.map(e => e.date), ...achievements.map(row => row.date)]);
  const finishedDates = new Map(tasks.map(t => [t.id, t.deadline_completed_ledger ?? t.deadline_completed_on]));
  const plans = new Set(slots.filter(s => {
    const completed = finishedDates.get(s.task_id ?? '');
    return s.source !== 'routine' && !s.shifted_to_date && (!completed || s.date <= completed);
  }).map(s => s.date));
  const states = new Map(dates.map(date => [date, settled.has(date) ? '已结账'
    : !plans.has(date) && !ledgerEntries.has(date) ? recorded.has(date) ? '已记录 · 无需结账' : '未记录'
    : date <= (recovery?.through ?? '') ? '已归档 · 未确认' : '待结账']));
  const coverage = { states, recorded: recorded.size, pending: dates.filter(d => states.get(d) === '待结账').length, blank: dates.filter(d => states.get(d) === '未记录').length,
    archived: dates.filter(d => states.get(d) === '已归档 · 未确认').length };
  const activeDates = dates.filter(d => !recovery || d >= recovery.book || settled.has(d) ||
    (d > recovery.through && ledgerEntries.has(d)));
  const recurring = routines.map(routine => routinePeriod(routine, activeDates, ctx, settled, logged, outcomes)).filter(row => row.occurrences.length);
  const past = history.filter(row => row.confirmed_at && !row.needs_recompute).flatMap(row => {
    const snapshot = reportItems(row);
    return [...snapshot.items, ...snapshot.unplanned].map(item => ({ ...item, date: row.date }));
  });
  const isRoutine = (row: ActivityRow) => routineFor(row) || row.log_ids.some(id => logMap.get(id)?.routine_id);
  const patterns = activityPatterns(rows.filter(row => !isRoutine(row)), past.filter(row => !isRoutine(row)), tasks, logMap,
    new Set(routines.filter(row => !row.archived_at && (!row.end_date || row.end_date >= end)).map(row => normalize(row.title))));
  const taskRows = taskHistory(rows);
  return {
    progress, achievements, coverage, patterns, recurring, groups: [...groups.values()].sort((a, b) => b.actualMin - a.actualMin || b.plannedMin - a.plannedMin),
    groupNames, separateTitles, titles: [...new Set(rows.map(row => row.title))], history: taskRows,
    reviews: reviewChoices(patterns, taskRows, await reviewResolvedDates(taskRows, tasks, end, reviewThrough)),
  };
}
