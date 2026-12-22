/**
 * M6 提醒的落库层（PRD §4.6 实现要点）：
 * - 判据在 src/core/reminder.ts，这里只负责「从库里凑输入 + 幂等记账 + 逐条处置」；
 * - reminder_fire 主键 (rule_id, fire_date) 保证同一天同一件事只发一次，重复扫描只回读旧行；
 * - 站内提醒中心是唯一真相源：本模块不产生系统通知，UI 拿 topBar() 画那条细条。
 */
import type {
  IsoDate, LogEntryRow, PlanSlotRow, ReminderFireRow, ReminderRow, RoutineContext, RoutineRow, TaskRow,
} from '../types';
import { diffDays, todayISO, weekStart } from '../core/date';
import { expandRoutine } from '../core/routine';
import type { ReminderCtx, ReminderDraft, ReminderInstance, ReminderInsight, ReminderSettings, ReminderSlot, ReminderVague } from '../core/reminder';
import { DEFAULT_REMINDER_SETTINGS, REMINDER_RULES, dueReminders, softenForVague } from '../core/reminder';
import { all, byIndex, get, put, settingGet, transact } from './db';
import { pendingRulings, previewDay } from './diff';
import { PLAN_CHECK_DEFERRED } from '../core/plan';

/** 周日是一周的最后一天（week_starts_on_monday=1 时），周报只在它那天发 */
const weekEnd = (d: IsoDate, monday: boolean) => new Date(Date.parse(weekStart(d, monday) + 'T00:00:00Z') + 6 * 86400000).toISOString().slice(0, 10);

/** 硬约：上课/会议/约/面试/考试——提前量翻倍（PRD §5.5），错过一次的代价不是一次拖延 */
const HARD_RE = /上课|课$|会议|例会|约|面试|考试|答辩/;

/** reminder 表登记 7 行：PRD §4.6 的 6 条 + 结论投递开关 */
export async function ensureReminders(): Promise<number> {
  const have = new Set((await all('reminder')).map(r => r.id));
  const writes: ReminderRow[] = [];
  for (const [kind, rule] of Object.entries(REMINDER_RULES)) {
    if (kind === 'overflow' || have.has(kind)) continue;
    writes.push({
      id: kind, kind: kind as ReminderRow['kind'], lead_min: rule.lead_min,
      rule_json: JSON.stringify({ label: rule.label, at: rule.at, priority: rule.priority }),
      channel: 'inbox', enabled: rule.enabled,
    });
  }
  if (writes.length) await transact(['reminder'], 'readwrite', tx => Promise.all(writes.map(w => tx.objectStore('reminder').put(w))));
  return writes.length;
}

async function settingNum(key: string, fallback: number): Promise<number> {
  const raw = await settingGet(key);
  const v = raw == null ? NaN : Number(raw);
  return Number.isFinite(v) ? v : fallback;
}

async function settingStr(key: string, fallback: string): Promise<string> {
  const raw = await settingGet(key);
  return raw && /^\d{1,2}:\d{2}$/.test(raw) ? raw : fallback;
}

export async function reminderSettings(): Promise<ReminderSettings> {
  return {
    before_min: await settingNum('remind_before_min', DEFAULT_REMINDER_SETTINGS.before_min),
    start_late_min: await settingNum('remind_start_late_min', DEFAULT_REMINDER_SETTINGS.start_late_min),
    day_close_at: await settingStr('remind_day_close_at', DEFAULT_REMINDER_SETTINGS.day_close_at),
    week_report_at: await settingStr('remind_week_report_at', DEFAULT_REMINDER_SETTINGS.week_report_at),
    vague_days: await settingNum('remind_vague_days', DEFAULT_REMINDER_SETTINGS.vague_days),
    vague_min: await settingNum('remind_vague_min', DEFAULT_REMINDER_SETTINGS.vague_min),
    shift_nag: await settingNum('remind_shift_nag', DEFAULT_REMINDER_SETTINGS.shift_nag),
    daily_cap: await settingNum('remind_daily_cap', DEFAULT_REMINDER_SETTINGS.daily_cap),
  };
}

async function todayInstances(date: string): Promise<ReminderInstance[]> {
  const routines = await all('routine');
  const anchor = (await settingGet('anchor_date')) || date;
  const ws = (await settingGet('week_starts_on_monday')) !== '0' ? 1 : 0;
  const ctx: RoutineContext = { anchor_date: anchor, week_starts_on_monday: ws as 0 | 1 };
  const out: ReminderInstance[] = [];
  for (const r of routines) {
    const inst = expandRoutine(r as RoutineRow, date, ctx);
    if (!inst) continue;
    const hay = inst.title + ' ' + (inst.location ?? '');
    out.push({
      routine_id: inst.routine_id, title: inst.title, start_time: inst.start_time, end_time: inst.end_time,
      location: inst.location, hard: inst.category === 'class' || inst.category === 'meeting' || HARD_RE.test(hay),
    });
  }
  return out;
}

/** 当天计划块 + 任务字段 + 有没有对应实录/结局，凑成提醒判据要的输入形状 */
async function todaySlots(date: string): Promise<ReminderSlot[]> {
  const [slots, later, tasks, logs, outcomes, deferred] = await Promise.all([
    byIndex('plan_slot', 'by_date', date), byIndex('plan_slot', 'by_date', IDBKeyRange.lowerBound(date, true)),
    all('task'), byIndex('log_entry', 'by_date', date), all('outcome'), deferredPlanChecks(date),
  ]);
  const moved = new Set(later.map(slot => slot.shifted_from_id));
  const byTask = new Map((tasks as TaskRow[]).map(t => [t.id, t]));
  const logged = new Set((logs as LogEntryRow[]).filter(l => l.task_id).map(l => l.task_id as string));
  const decisions = new Map(outcomes.map(outcome => [outcome.plan_slot_id, outcome]));
  const out: ReminderSlot[] = [];
  for (const s of slots as PlanSlotRow[]) {
    if (!s.task_id || s.shifted_to_date || moved.has(s.id)) continue;
    const t = byTask.get(s.task_id);
    if (!t || t.hold || t.deadline_completed_on || t.state === 'done' || t.state === 'dropped') continue;
    const decision = decisions.get(s.id);
    const st = decision?.state;
    out.push({
      id: s.id, task_id: t.id, title: t.title,
      start_time: s.start_time, end_time: s.end_time, planned_mode: s.planned_mode,
      minutes: s.minutes, due_date: t.due_date, shift_count: t.shift_count, state: t.state,
      has_log: logged.has(t.id), done: st === 'done' || st === 'done_inferred',
      skip_start: deferred.has(s.id) || (decision?.decided_by === 'user' && st !== 'unknown'),
      concreteness: t.concreteness,
    });
  }
  return out;
}

async function vaguePile(date: string): Promise<ReminderVague[]> {
  const tasks = await all('task');
  return (tasks as TaskRow[])
    .filter(t => t.state === 'vague' && !t.hold && !t.deadline_tracked)
    .map(t => ({ id: t.id, title: t.title, age_days: diffDays((t.created_at || date + 'T00:00:00').slice(0, 10), date), concreteness: t.concreteness }));
}

/** 未投递的结论：月/年窗口的结论留在报告页，不进今日提醒 */
async function pendingInsights(): Promise<ReminderInsight[]> {
  const rows = await all('insight');
  return rows.filter(r => !r.delivered_at && (r.scope === 'day' || r.scope === 'week')).slice(0, 3)
    .map(r => ({ id: r.id, headline: r.headline, action_id: r.action_id, severity: r.severity }));
}

export async function reminderCtxFor(date: IsoDate = todayISO(), now?: string): Promise<ReminderCtx> {
  const [instances, slots, vague, insights, settings, offRows, cut, week] = await Promise.all([
    todayInstances(date), todaySlots(date), vaguePile(date), pendingInsights(), reminderSettings(), all('reminder'),
    settingGet('day_cut_hour'), settingGet('week_starts_on_monday'),
  ]);
  const report = await get('diff_report', date);
  const pending = report?.confirmed_at ? 0 : pendingRulings(await previewDay(date), { includeInferredMisses: true }).length;
  const nowHm = now ?? new Date().toTimeString().slice(0, 5);
  return {
    date,
    now: nowHm,
    cut_hour: Number(cut ?? '4'),
    settings,
    instances,
    slots,
    vague,
    insights,
    report: { confirmed_at: report?.confirmed_at ?? null, pending_cnt: pending },
    is_week_end: date === weekEnd(date, week !== '0'),
    off: (offRows as ReminderRow[]).filter(r => r.enabled === 0).map(r => r.id),
  };
}

export interface ReminderItem extends ReminderDraft {
  date: IsoDate;
  fired_at: string;
  ack: 0 | 1;
  /** 被同事务的更高优先级规则合并掉 */
  merged_text?: string;
}

/**
 * 扫一遍今天的提醒：命中即记账，已记过的回读旧行（fired_at 保持首次时刻，列表顺序才稳定）。
 * 结论类提醒在记账的同时把 insight 标成已投递——一条结论只推一次是 §5 的口径。
 */
export async function scanReminders(date: IsoDate = todayISO(), now?: string): Promise<{ items: ReminderItem[]; dropped: number; fresh: number; skipped: { kind: string; why: string }[] }> {
  await ensureReminders();
  const ctx = await reminderCtxFor(date, now);
  const res = dueReminders(ctx);
  const soft = new Map((ctx.slots ?? []).map(s => [s.task_id, s]));
  const nowIso = new Date().toISOString();
  let fresh = 0;
  const items: ReminderItem[] = [];
  for (const draft of res.items) {
    const d = withSoftener(draft, soft);
    const key: [string, IsoDate] = [d.rule_id, date];
    const old = await get('reminder_fire', key);
    if (!old) {
      await put('reminder_fire', { rule_id: d.rule_id, fire_date: date, fired_at: nowIso, ack: 0 });
      fresh += 1;
      if (d.kind === 'insight') await markInsightDelivered(d.rule_id.slice('insight:'.length));
    }
    items.push({ ...d, date, fired_at: old?.fired_at ?? nowIso, ack: (old?.ack ?? 0) as 0 | 1 });
  }
  return { items, dropped: res.dropped, fresh, skipped: res.skipped };
}

function withSoftener(draft: ReminderDraft, slots: Map<string | null | undefined, ReminderSlot>): ReminderDraft {
  const slot = draft.task_id ? slots.get(draft.task_id) : undefined;
  if (!slot || slot.concreteness == null) return draft;
  return softenForVague(draft, { title: slot.title, concreteness: slot.concreteness });
}

async function markInsightDelivered(id: string): Promise<void> {
  const row = await get('insight', id);
  if (!row || row.delivered_at) return;
  await put('insight', { ...row, delivered_at: new Date().toISOString() });
}

export async function listFires(date: IsoDate): Promise<ReminderFireRow[]> {
  return (await byIndex('reminder_fire', 'by_date', date)).filter(row => !row.rule_id.startsWith(PLAN_CHECK_DEFERRED));
}

export async function deferredPlanChecks(date: IsoDate): Promise<Set<string>> {
  const rows = await byIndex('reminder_fire', 'by_date', date);
  return new Set(rows.filter(row => row.ack && row.rule_id.startsWith(PLAN_CHECK_DEFERRED))
    .map(row => row.rule_id.slice(PLAN_CHECK_DEFERRED.length)));
}

export async function deferPlanCheck(date: IsoDate, slotId: string): Promise<() => Promise<void>> {
  const rule_id = PLAN_CHECK_DEFERRED + slotId;
  const key: [string, IsoDate] = [rule_id, date];
  const tick = new Date().toISOString();
  const change = await transact(['reminder_fire'], 'readwrite', async tx => {
    const store = tx.objectStore('reminder_fire');
    const current = await store.get(key);
    if (current?.ack) return null;
    await store.put({ rule_id, fire_date: date, fired_at: tick, ack: 1 });
    return { current };
  });
  return async () => {
    if (!change) return;
    await transact(['reminder_fire'], 'readwrite', async tx => {
      const store = tx.objectStore('reminder_fire');
      if ((await store.get(key))?.fired_at !== tick) return;
      if (change.current) await store.put(change.current);
      else await store.delete(key);
    });
  };
}

/** 逐条处置（design §2：提醒不许有「全部已读」这种把判定抹平的按钮） */
export async function ackReminder(ruleId: string, date: IsoDate): Promise<void> {
  const row = await get('reminder_fire', [ruleId, date]);
  if (!row) return;
  await put('reminder_fire', { ...row, ack: 1 });
}

/** 整条静默：关掉规则本身，设置页能再打开 */
export async function silenceReminder(kind: string): Promise<void> {
  const row = await get('reminder', kind);
  if (!row) return;
  await put('reminder', { ...row, enabled: 0 });
}

export async function wakeReminder(kind: string): Promise<void> {
  const row = await get('reminder', kind);
  if (!row) return;
  await put('reminder', { ...row, enabled: 1 });
}

/** 今日还没处置的提醒（列表顺序即优先级） */
export async function openReminders(date: IsoDate = todayISO(), now?: string): Promise<ReminderItem[]> {
  const { items } = await scanReminders(date, now);
  return items.filter(i => !i.ack);
}

/** 顶部细条只放一条：优先级最高且没处置的（design P5：提醒不是打断） */
export async function topBar(date: IsoDate = todayISO(), now?: string): Promise<ReminderItem | null> {
  const open = await openReminders(date, now);
  return open[0] ?? null;
}
