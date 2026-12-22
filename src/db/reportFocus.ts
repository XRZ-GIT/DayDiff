import { returnState } from './returnState';
import { addDays, diffDays, isValidDate, PLAN_AHEAD_DAYS } from '../core/date';
import { normalize } from '../core/normalize';
import type { Bucket, PlanSlotRow, TaskRow } from '../types';
import { all, byIndex } from './db';
import { previewDay, rangeReports, reportItems } from './diff';
import { DONE_RESULTS, type ActivityGroup, type ActivityRow, type ReviewChoice } from './reportActivity';
import { REPORT_SMART_LIMIT, type SmartReportInput, type SmartReportResult } from './llm';

export interface ReportGoal {
  id: string;
  title: string;
  categories: string[];
  rows: ActivityRow[];
  sourceGoals?: Pick<ReportGoal, 'id' | 'title'>[];
  locked: boolean;
  done: number;
  mustDone: number;
  recovered: boolean;
}

export interface ReportRisk {
  id: string;
  slotId: string;
  date: string;
  title: string;
  due: string | null;
  must: boolean;
  missed: number;
  partial?: number;
  shifted: number;
  bucket: Bucket;
  rows: ActivityRow[];
}

const terminal = (bucket: Bucket) => DONE_RESULTS.includes(bucket) || bucket === 'dropped' || bucket === 'excluded';
export const reportRowKey = (row: ActivityRow) => JSON.stringify([row.date, row.plan_slot_id, row.log_ids, row.title]);

function explicitGoal(title: string): string {
  return /^【([^】]{2,36})】\s*\S/.exec(title)?.[1]?.trim() ?? '';
}

function goalOf(title: string, taskId: string | null, names: ReadonlyMap<string, string>, separate: ReadonlySet<string>,
  tasks: ReadonlyMap<string, TaskRow>) {
  const name = normalize(title);
  if (separate.has(name)) return { id: 'separate:' + name, title, locked: true };
  const manual = names.get(name);
  const parent = tasks.get(tasks.get(taskId ?? '')?.parent_id ?? '');
  const shared = manual || parent?.title || explicitGoal(title);
  return { id: shared ? 'goal:' + normalize(shared) : 'title:' + name, title: shared || title, locked: !!manual };
}

export function makeGoals(groups: readonly ActivityGroup[], names: ReadonlyMap<string, string>, separate: ReadonlySet<string>,
  tasks: ReadonlyMap<string, TaskRow>, plans: ReadonlyMap<string, PlanSlotRow>): ReportGoal[] {
  const indexed = new Map<string, ReportGoal>();
  const seen = new Set<string>();
  for (const group of groups) {
    for (const row of group.rows) {
      const key = reportRowKey(row);
      if (seen.has(key)) continue;
      seen.add(key);
      const identity = goalOf(row.title, row.task_id, names, separate, tasks);
      const id = identity.id === 'title:' ? 'title:' + key : identity.id;
      const goal = indexed.get(id) ?? { ...identity, id, rows: [], categories: [], done: 0, mustDone: 0, recovered: false };
      if (identity.locked && !goal.locked) {
        goal.title = identity.title;
        goal.locked = true;
      }
      goal.rows.push(row);
      if (!goal.categories.includes(group.label)) goal.categories.push(group.label);
      if (DONE_RESULTS.includes(row.bucket)) {
        goal.done++;
        if (plans.get(row.plan_slot_id ?? '')?.priority === 'must') goal.mustDone++;
      }
      indexed.set(id, goal);
    }
  }
  return rankGoals([...indexed.values()].map(goal => {
    const newestDone = new Map<string, string>();
    for (const row of goal.rows) {
      if (row.task_id && DONE_RESULTS.includes(row.bucket) && row.date > (newestDone.get(row.task_id) ?? '')) {
        newestDone.set(row.task_id, row.date);
      }
    }
    return { ...goal, recovered: goal.rows.some(row => row.date < (newestDone.get(row.task_id ?? '') ?? '') &&
      (row.bucket === 'missed' || row.bucket === 'partial')) };
  }));
}

export function risksByGoal(goals: readonly ReportGoal[], risks: readonly ReportRisk[], names: ReadonlyMap<string, string>,
  separate: ReadonlySet<string>, tasks: ReadonlyMap<string, TaskRow>): Map<string, ReportRisk[]> {
  const byIdentity = new Map<string, string>();
  const byTask = new Map<string, string>();
  for (const goal of goals) for (const row of goal.rows) {
    const identity = goalOf(row.title, row.task_id, names, separate, tasks).id;
    if (identity !== 'title:') byIdentity.set(identity, goal.id);
    if (row.task_id) byTask.set(row.task_id, goal.id);
  }
  const grouped = new Map<string, ReportRisk[]>();
  for (const risk of risks) {
    const id = byTask.get(risk.id) ?? byIdentity.get(goalOf(risk.title, risk.id, names, separate, tasks).id);
    if (!id) continue;
    const related = grouped.get(id) ?? [];
    related.push(risk);
    grouped.set(id, related);
  }
  return grouped;
}

function rankGoals(goals: ReportGoal[]): ReportGoal[] {
  return goals.sort((a, b) => b.mustDone - a.mustDone || Number(b.recovered) - Number(a.recovered) ||
    b.done - a.done || b.rows.length - a.rows.length || a.id.localeCompare(b.id));
}

export function applySmartGroups(goals: readonly ReportGoal[], input: SmartReportInput, smart: SmartReportResult | null): ReportGoal[] {
  if (!smart?.groups.length) return [...goals];
  const byId = new Map(goals.map(goal => [goal.id, goal]));
  const merged: ReportGoal[] = [];
  for (const group of smart.groups) {
    const components = group.ids.map(id => byId.get(input.goals[id - 1]?.key));
    if (components.length < 2 || !components.every(goal => goal !== undefined) || components.some(goal => goal.locked)) continue;
    for (const goal of components) byId.delete(goal.id);
    merged.push({
      id: 'smart:' + components.map(goal => goal.id).join('|'), title: group.label,
      categories: [...new Set(components.flatMap(goal => goal.categories))],
      sourceGoals: components.map(({ id, title }) => ({ id, title })),
      rows: components.flatMap(goal => goal.rows), locked: false,
      done: components.reduce((sum, goal) => sum + goal.done, 0),
      mustDone: components.reduce((sum, goal) => sum + goal.mustDone, 0), recovered: components.some(goal => goal.recovered),
    });
  }
  return rankGoals([...byId.values(), ...merged]);
}

export function smartReportInput(goals: readonly ReportGoal[], risks: readonly ReportRisk[], reviews: readonly ReviewChoice[]): SmartReportInput {
  const buckets = new Map<string, ReportGoal[]>();
  for (const goal of goals) {
    if (goal.locked) continue;
    const category = goal.categories[0] ?? '';
    const items = buckets.get(category) ?? [];
    items.push(goal);
    buckets.set(category, items);
  }
  const selected: ReportGoal[] = [];
  for (let index = 0; index < REPORT_SMART_LIMIT && selected.length < REPORT_SMART_LIMIT; index++) {
    for (const items of buckets.values()) {
      if (items[index]) selected.push(items[index]);
      if (selected.length === REPORT_SMART_LIMIT) break;
    }
  }
  return {
    goals: selected.map(goal => ({
      key: goal.id, title: goal.title, categories: goal.categories,
      examples: [...new Set(goal.rows.map(row => row.title))].slice(0, 3), done: goal.done,
    })),
    risks: risks.slice(0, 6).map(risk => ({ title: risk.title, status: risk.bucket, due: risk.due })),
    reviews: reviews.map(review => review.text),
  };
}

export async function loadReportFocus(start: string, end: string, book: string, rows: readonly ActivityRow[]) {
  const horizon = addDays(book, 1);
  const [slots, tasks, rulings, recovery] = await Promise.all([
    byIndex('plan_slot', 'by_date', IDBKeyRange.upperBound(addDays(book, PLAN_AHEAD_DAYS))), all('task'), all('outcome'), returnState(),
  ]);
  const taskMap = new Map(tasks.map(task => [task.id, task]));
  const plans = new Map<string, PlanSlotRow>(slots.map(slot => [slot.id, slot]));
  const currentPeriod = start <= book && book <= end;
  const periodEnd = currentPeriod ? horizon : end;
  const keyOf = (slot: PlanSlotRow) => slot.task_id ?? slot.id;
  const period = new Set(slots.filter(slot => slot.source !== 'routine' &&
    slot.date >= start && slot.date <= periodEnd).map(keyOf));
  const carryover = new Set(currentPeriod ? slots.filter(slot => slot.source !== 'routine' &&
    slot.priority === 'must' && slot.date < start).map(keyOf) : []);
  const family = new Map<string, PlanSlotRow[]>();
  const dates = new Set([book]);
  const forwarded = new Set<string>();
  for (const slot of slots) {
    const key = keyOf(slot);
    if ((!period.has(key) && !carryover.has(key)) || slot.source === 'routine') continue;
    const items = family.get(key) ?? [];
    items.push(slot);
    family.set(key, items);
    dates.add(slot.date);
    if (slot.shifted_from_id) forwarded.add(slot.shifted_from_id);
  }
  const snapshots = new Map<string, ActivityRow>();
  const firstDate = slots.find(slot => dates.has(slot.date))?.date ?? book;
  const reports = await rangeReports(firstDate < book ? firstDate : book, book);
  for (const report of reports) {
    if (!dates.has(report.date) || !report.confirmed_at || report.needs_recompute) continue;
    for (const row of reportItems(report).items) if (row.plan_slot_id) snapshots.set(row.plan_slot_id, { ...row, date: report.date });
  }
  const today = slots.some(slot => slot.date === book && family.has(keyOf(slot))) &&
    !reports.some(report => report.date === book && report.confirmed_at && !report.needs_recompute)
    ? await previewDay(book) : null;
  for (const row of today?.items ?? []) if (row.plan_slot_id) snapshots.set(row.plan_slot_id, { ...row, date: book });
  const explicit = new Map(rulings.filter(row => row.decided_by === 'user' && row.date <= book)
    .map(row => [row.plan_slot_id, row.state === 'done_inferred' ? 'done' : row.state]));
  const evidence = new Map(rows.flatMap(row => row.plan_slot_id ? [[row.plan_slot_id, row] as const] : []));
  const risks: ReportRisk[] = [];
  for (const [id, slotsForTask] of family) {
    const task = taskMap.get(id);
    if (task?.hold || task?.deadline_completed_on || task && ['done', 'dropped', 'someday'].includes(task.state)) continue;
    const ordered = [...slotsForTask].sort((a, b) => b.date.localeCompare(a.date) || b.updated_at.localeCompare(a.updated_at));
    const bucketOf = (slot: PlanSlotRow): Bucket => explicit.get(slot.id) ?? snapshots.get(slot.id)?.bucket ?? 'unknown';
    const pending = ordered.filter(slot => slot.date > (task?.recovered_through ?? '') &&
      (task?.deadline_tracked || slot.date > (recovery?.through ?? '')) && !slot.shifted_to_date && !forwarded.has(slot.id) && bucketOf(slot) !== 'shifted' && !terminal(bucketOf(slot)));
    const dueOf = (slot: PlanSlotRow) => task?.due_date && isValidDate(task.due_date) ? task.due_date : slot.date;
    const urgentSlot = pending.filter(slot => slot.priority === 'must' && dueOf(slot) <= horizon)
      .sort((a, b) => dueOf(a).localeCompare(dueOf(b)) || a.date.localeCompare(b.date) ||
        (a.start_time ?? '99:99').localeCompare(b.start_time ?? '99:99'))[0];
    const active = urgentSlot ?? pending[0];
    if (!active) continue;
    // 顺延只合并显式关联的前后格。已结清的链不会给其他独立排期增加次数。
    const current = new Set<PlanSlotRow>();
    for (const slot of pending) {
      let step: PlanSlotRow | undefined = slot;
      while (step && keyOf(step) === id && !terminal(bucketOf(step)) && !current.has(step)) {
        current.add(step);
        step = step.shifted_from_id ? plans.get(step.shifted_from_id) : undefined;
      }
    }
    const bucketInChain = (slot: PlanSlotRow): Bucket => (slot.shifted_to_date || forwarded.has(slot.id)) && bucketOf(slot) === 'unknown' ? 'shifted' : bucketOf(slot);
    const history = ordered.filter(slot => current.has(slot));
    const lastDone = ordered.find(slot => DONE_RESULTS.includes(bucketOf(slot)))?.date ?? '';
    const recent = history.filter(slot => slot.date >= lastDone);
    const missedDays = new Set(recent.filter(slot => bucketInChain(slot) === 'missed').map(slot => slot.date));
    const partialDays = new Set(recent.filter(slot => bucketInChain(slot) === 'partial').map(slot => slot.date));
    const shiftedDays = new Set(recent.filter(slot => bucketInChain(slot) === 'shifted').map(slot => slot.date));
    if (!urgentSlot && (!period.has(id) || new Set([...missedDays, ...partialDays]).size < 2)) continue;
    risks.push({
      id, title: task?.title ?? snapshots.get(active.id)?.title ?? '未命名计划',
      slotId: active.id, date: active.date, due: urgentSlot ? dueOf(urgentSlot) : null, must: active.priority === 'must',
      missed: missedDays.size, partial: partialDays.size, shifted: shiftedDays.size, bucket: bucketOf(active),
      rows: history.flatMap(slot => {
        const row = snapshots.get(slot.id) ?? evidence.get(slot.id);
        return row ? [{ ...row, bucket: bucketInChain(slot) }] : [];
      }),
    });
  }
  risks.sort((a, b) => (a.due ?? '9999').localeCompare(b.due ?? '9999') || b.missed + (b.partial ?? 0) - a.missed - (a.partial ?? 0));
  return { taskMap, plans, risks, bookSettled: reports.some(report => report.date === book && !!report.confirmed_at) };
}

export function riskReason(risk: ReportRisk, book: string): string {
  const until = risk.due ? diffDays(book, risk.due) : null;
  return [
    until == null ? '' : until < 0 ? '已过期 ' + -until + ' 天' : until === 0 ? '今天到期' : '明天到期',
    risk.missed ? '没做 ' + risk.missed + ' 次' : '',
    risk.partial ? '没做完 ' + risk.partial + ' 次' : '',
    risk.shifted ? '顺延 ' + risk.shifted + ' 次' : '',
    risk.bucket === 'unknown' ? '最新安排待确认' : '',
  ].filter(Boolean).join(' · ');
}
