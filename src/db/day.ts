/**
 * 今日页的取数与写入（PRD §4.2/§4.3/§5）。
 * 几何在 core/axis（纯函数），这里只把库里的行拼成它要的形态，并提供页面上每个按钮对应的写。
 * 破坏性动作一律返回 revert()：撤销只做一次、就在 toast 里（design §1 P4、§2 点击预算）。
 */
import { restoreRemoved, trashKey } from './trash';
import { growthStage } from '../core/moments';
import type { AxisItem, DayAxis } from '../core/axis';
import { buildAxis } from '../core/axis';
import type { DiffItem, LogEntryRow, PlanSlotRow, TaskRow } from '../types';
import { addDays, dayKeyFor, dayWord, isValidDate, ledgerClockAt, localISODate, MINUTES_PER_DAY, nowMinutes, offsetOfMinute, parseHM, toHM } from '../core/date';
import { stepRange } from '../core/timeline';
import { needsPlanCheck, planCheckAt } from '../core/plan';
import { parseQuick, quickPreviewLabel, type QuickParse } from '../core/quicklog';
import { normalize } from '../core/normalize';
import { asSlot, byIndex, del, get, markReportsChanged, put, settingGet, transact } from './db';
import { loadDayData, previewDay } from './diff';
import { createTask, planTask } from './task';
import { isBaselineLog, isBaselineSlot, planMinutes } from '../core/reconcile';
import type { DayMetrics } from '../core/reconcile';

export interface DayBlock extends AxisItem {
  task?: TaskRow | null;
  slot?: PlanSlotRow;
  log?: LogEntryRow;
  /**
   * 这条时段里实际发生的记录。同一格画两块（计划一块、实录一块）是「互相压」的根因：
   * 实录按重叠率并进它所属的计划/底图格，格子自己说「预计 60m · 实际 40m」。
   */
  logs?: LogEntryRow[];
  /** 底图格的 routine id：实录要归到它所属的那堂课/那班车上，而不是另画一块 */
  routine_id?: string | null;
  /** 计划块的对账结果：UI 用它决定「已 12m」「推定」角标与颜色 */
  item?: DiffItem;
  pendingRoutine?: '待开始' | '待记录';
}

export interface ListRow { slot: PlanSlotRow; task: TaskRow | null; item?: DiffItem }

export interface TimerState { paused?:boolean; segments?:[number,number][]; resumed?:number; slot_id: string; task_id: string | null; title: string; started_min: number; started_at: string; date?: string }

export interface DayView {
  date: string;
  is_today: boolean;
  /** 未来日：可以排计划，但「已经发生的事」记不了——时间还没走到 */
  is_future: boolean;
  /** 今天/今晚/明天/后天/周X：页面标题与所有指代这天的文案都读它（PRD §5） */
  label: string;
  /** 已过零点、这本账还没到日切点：词要说清「凌晨发生的事还归这本」 */
  overnight: boolean;
  /** 日切时刻（设置页那条），过零点的两句解释都要用它 */
  cut_hour: number;
  /** 历史日：只读（design §5 TimeAxis 的「历史不可编辑」） */
  editable: boolean;
  axis: DayAxis;
  blocks: DayBlock[];
  /** 没有时段的实录：不在轴上，只在流水账末尾出现，点开还是那层可以改时长或删除 */
  timeless: DayBlock[];
  list_rows: ListRow[];
  /** 可计划额度：空隙总和，再被 plan_capacity_per_day 截一刀 */
  free_min: number;
  capacity_min: number;
  capacity_capped: boolean;
  planned_min: number;
  load: number | null;
  growth: number;
  metrics: DayMetrics;
  unknown_cnt: number;
  /** 这天结过账没有：「下一步」条靠它决定是催判定还是催结账 */
  settled: boolean;
  confirmedAt?: string | null;
  needs_recompute: boolean;
  now_min: number | null;
  timer: TimerState | null;
}

const TIMER_KEY = 'timer_active';

/**
 * 日切值顺手缓存：页面要在第一次渲染就把默认日期定成「账本日」，不能等一个 await。
 * App 的 boot 取数会先跑一次 dayView，所以页面拿到的已经是库里的设置。
 */
let cutCache = 4;
async function cutHour(): Promise<number> {
  cutCache = Number(await settingGet('day_cut_hour') ?? '4');
  return cutCache;
}

/** 今天＝日切口径的那天：凌晨 3 点按 4 点日切算，还属于昨天那本账（PRD §3.2-5） */
export const todayLedger = (): string => dayKeyFor(new Date(), cutCache);
/** boot 时把日切读进缓存，页面第一次渲染就能拿到正确的「今天」 */
export const primeCutHour = (): Promise<number> => cutHour();

function parseTimer(raw: string | null | undefined): TimerState | null {
  if (!raw) return null;
  try { return JSON.parse(raw) as TimerState; } catch { return null; }
}

export async function timerState(): Promise<TimerState | null> {
  return parseTimer(await settingGet(TIMER_KEY));
}

/** 轴按墙上钟点画，所以这里只取墙上分钟；「凌晨算哪一天」由 dayKeyFor 单独判（PRD §3.2-5） */
const wallMinutes = (iso: string): number => {
  const d = new Date(iso);
  return d.getHours() * 60 + d.getMinutes();
};

function clockSpan(start_time: string, end_time: string) {
  const start = parseHM(start_time);
  const end = parseHM(end_time);
  return { start, end: end <= start ? end + MINUTES_PER_DAY : end, start_time, end_time };
}

/**
 * `now` 只为「过零点翻页」这一个事实服务：账本日按日切点算，相对词按墙上日历算，
 * 两者在 0–日切点之间不是同一天（用户 11-26：过零点了，次日那格还被叫成「明天」）。
 */
export async function dayView(date: string, today?: string, now?: Date): Promise<DayView> {
  const instant = now ?? new Date();
  const [cut, { bundle, routines: routineRows, report }, cap, timer] = await Promise.all([
    cutHour(), loadDayData(date), settingGet('plan_capacity_per_day'), timerState(),
  ]);
  const ref = today ?? dayKeyFor(instant, cut);
  const clock = nowMinutes(instant);
  const deferRoutineMisses = date >= ref && !report?.confirmed_at;
  const rec = await previewDay(date, { bundle, deferRoutineMisses });
  // 夹具只钉账本日、没给钟点时两个锚一起钉住，否则种子那天会被说成「前天」；真机给了 now 就以墙上日历为词锚
  const wall = today && !now ? today : localISODate(instant);
  const overnight = wall !== ref;
  const taskById = new Map(bundle.tasks.map(t => [t.id, t]));
  const itemBySlot = new Map(rec.items.map(i => [i.plan_slot_id ?? '', i]));
  const itemByLog = new Map(rec.items.flatMap(i => i.log_ids.map(id => [id, i] as const)));
  const routines = new Map(routineRows.map(r => [r.id, r]));
  const blocks: DayBlock[] = [];
  /** 只记了时长、没写时段的实录：不进轴（没有几何可画），但必须在流水账里看得见，否则它就是一条删不掉的记录 */
  const timeless: DayBlock[] = [];
  const push = (over: Partial<DayBlock> & Pick<AxisItem, 'id' | 'kind' | 'title' | 'start' | 'end'>): void => {
    blocks.push({ minutes: over.end - over.start, planned_min: over.end - over.start, col: -1, cols: 1, overflow: false, ...over } as DayBlock);
  };
  const pushTimeless = (over: Partial<DayBlock> & Pick<AxisItem, 'id' | 'kind' | 'title'>): void => {
    timeless.push({ start: 0, end: 0, start_time: null, end_time: null, minutes: 0, planned_min: 0, col: -1, cols: 1, overflow: false, ...over } as DayBlock);
  };

  const cats = bundle.routineCats;
  for (const b of bundle.baselineSlots) {
    const rid = b.id.split(':')[2];
    const routine = routines.get(rid);
    // 健身这类自主日常不是「占用」：它该出现在计划里、能被判做没做（用户：日常事情无法对账？）
    if (!isBaselineSlot(b, cats)) continue;
    if (!b.start_time || !b.end_time) continue;
    push({
      id: b.id, kind: 'baseline', title: routine?.title ?? '固定时段', routine_id: rid,
      ...clockSpan(b.start_time, b.end_time),
      locked: routine?.locked === 1, task_id: null, minutes: b.minutes ?? 0,
    });
  }
  // 保留对账凭据以支持恢复，取消的排期不占用时间轴或清单。
  const visibleSlots = bundle.slots.filter(s => {
    const task = s.task_id && taskById.get(s.task_id);
    if (!task) return true;
    const ended = task.deadline_completed_ledger ?? task.deadline_completed_on ?? task.finished_book;
    return !ended || date < ended;
  });
  for (const s of visibleSlots) {
    if (!s.start_time || !s.end_time) continue;
    if (isBaselineSlot(s, cats)) continue;                     // 上课/排班/通勤那批画在上面，别画两遍
    if (itemBySlot.get(s.id)?.shifted_to) continue;
    const task = s.task_id ? taskById.get(s.task_id) ?? null : null;
    const routine = s.routine_id ? routines.get(s.routine_id) ?? null : null;
    const minutes = planMinutes(s);
    const timing = clockSpan(s.start_time, s.end_time);
    const item = itemBySlot.get(s.id);
    const pending = deferRoutineMisses && s.source === 'routine' && item?.bucket === 'unknown';
    const ahead = date > ref || offsetOfMinute(timing.start, cut) >= offsetOfMinute(clock, cut);
    push({
      id: s.id, kind: 'plan', title: task?.title ?? routine?.title ?? '没绑事务的时段', task_id: s.task_id ?? null,
      ...timing,
      minutes, planned_min: minutes, slot: s, item, task,
      pendingRoutine: pending ? (ahead ? '待开始' : '待记录') : undefined,
    });
  }
  // 先按归属缩小范围，同一归属内仍按原顺序取首个覆盖足够的时段。
  const plans = new Map<DiffItem['plan_slot_id'] | undefined, DayBlock[]>();
  const baselines = new Map<DayBlock['routine_id'], DayBlock[]>();
  for (const block of blocks) {
    const index = block.kind === 'plan' ? plans : baselines;
    const key = block.kind === 'plan' ? block.item?.plan_slot_id : block.routine_id;
    const group = index.get(key);
    if (group) group.push(block);
    else index.set(key, [block]);
  }
  for (const l of bundle.logs) {
    const task = l.task_id ? taskById.get(l.task_id) ?? null : null;
    if (!l.start_time || !l.end_time) {
      pushTimeless({
        id: l.id, kind: 'actual', title: task?.title ?? l.note ?? '没写内容的记录', task_id: l.task_id ?? null,
        minutes: l.minutes ?? 0, log: l, item: itemByLog.get(l.id),
      });
      continue;
    }
    const timing = clockSpan(l.start_time, l.end_time);
    const { start, end } = timing;
    const span = Math.max(1, end - start);
    /** 覆盖多少算「这段就是在干这件事」：实录自身长度的六成。低于它就另起一块，不硬并 */
    const covers = (b: DayBlock) => (Math.min(b.end, end) - Math.max(b.start, start)) / span >= 0.6;

    // 归谁先看对账怎么说（log_ids 是判据），几何只是校验：判成同一件事的两块不许各画一遍
    const owner = itemByLog.get(l.id);
    const host = owner
      ? plans.get(owner.plan_slot_id)?.find(covers)
      : undefined;
    if (host) { (host.logs ??= []).push(l); continue; }

    // 上课/通勤的实录走底图那条题，落进「实录」层：它没对上计划，但更不是计划外（PRD §3.1 底图不占额度）
    const fromRoutine = !task && isBaselineLog(l, cats) ? routines.get(l.routine_id ?? '') : undefined;
    if (fromRoutine) {
      const base = baselines.get(l.routine_id)?.find(covers);
      if (base) { (base.logs ??= []).push(l); continue; }
    }
    push({
      id: l.id, kind: owner || fromRoutine ? 'actual' : 'unplanned',
      title: task?.title ?? l.note ?? fromRoutine?.title ?? '没写内容的记录', task_id: l.task_id ?? null,
      ...timing, minutes: l.minutes ?? (end - start), log: l,
      item: owner,
    });
  }

  // 轴只吃带时段的块；清单轨单独交给 ListTrack（design §3.5）
  const axisSources = blocks.map(b => ({
    id: b.id, kind: b.kind, title: b.title, task_id: b.task_id, minutes: b.minutes,
    start_time: b.start_time, end_time: b.end_time, planned_min: b.planned_min, locked: b.locked,
  }));
  const axis = buildAxis(axisSources, { maxCols: 3 });
  const placements = new Map<string, AxisItem>();
  for (const item of axis.items) if (!placements.has(item.id)) placements.set(item.id, item);
  for (const b of blocks) {
    const placed = placements.get(b.id);
    // 轴没收下这块（时段不合法）→ 交给＋N 胶囊，不许悄悄画在 0 列上压住别的块
    if (placed) { b.col = placed.col; b.cols = placed.cols; b.overflow = placed.overflow; }
    else b.overflow = true;
  }

  // 清单行的两种「没占时间格」：连钟点都没有（明天要开会），和只有钟点没有区间（下午两点开会）。
  // 后者不进轴——一个点画不成一块，硬给它一个区间就是替用户编他会开多久。
  const list_rows: ListRow[] = visibleSlots
    .filter(s => (s.planned_mode !== 'timed' || !s.end_time) && s.source !== 'routine' && !itemBySlot.get(s.id)?.shifted_to)
    .map(s => ({ slot: s, task: s.task_id ? taskById.get(s.task_id) ?? null : null, item: itemBySlot.get(s.id) }))
    .sort((a, b) => (a.slot.start_time ?? '99:99').localeCompare(b.slot.start_time ?? '99:99'));

  const perCap = Number(cap ?? '0');
  const capacity_min = perCap > 0 ? Math.min(axis.free_min, perCap) : axis.free_min;
  const pendingRoutineCount = blocks.filter(block => block.pendingRoutine).length;
  return {
    date, is_today: date === ref, is_future: date > ref, label: dayWord(date, ref, wall), overnight, cut_hour: cut,
    editable: date >= ref,
    axis, blocks, timeless, list_rows,
    free_min: axis.free_min, capacity_min, capacity_capped: capacity_min < axis.free_min,
    planned_min: axis.planned_min, load: axis.load,
    growth: date === ref ? growthStage(date, rec.items, bundle.tasks) : 0,
    metrics: rec.metrics, unknown_cnt: rec.metrics.unknown_cnt - pendingRoutineCount,
    settled: !!report?.confirmed_at,
    confirmedAt: report?.confirmed_at,
    needs_recompute: !!report?.needs_recompute,
    now_min: date === ref ? clock : null,
    timer: timer && timerBelongsTo(timer, date, cut) ? { ...timer, started_min: wallMinutes(timer.started_at) } : null,
  };
}

export function nextScheduledBlock(view: DayView, nowMin = view.now_min): DayBlock | undefined {
  if (!view.is_today || nowMin == null) return;
  const now = offsetOfMinute(nowMin, view.cut_hour);
  const offset = (block: DayBlock) => offsetOfMinute(block.start, view.cut_hour);
  return view.blocks
    .filter(block => (block.kind === 'baseline' || block.kind === 'plan') && offset(block) >= now &&
      (!block.item || block.item.bucket === 'unknown'))
    .sort((a, b) => offset(a) - offset(b))[0];
}

export function nextAppointment(view: DayView, nowMin: number) {
  const block = nextScheduledBlock(view, nowMin);
  const offset = (m: number) => offsetOfMinute(m, view.cut_hour);
  const now = offset(nowMin);
  let next = block ? { start: block.start, title: block.title, slot: block.slot, block: block as DayBlock | null } : undefined;
  if (view.is_today) for (const { slot, task, item } of view.list_rows) {
    if (!slot.start_time || item && item.bucket !== 'unknown' || slot.id === view.timer?.slot_id) continue;
    const start = parseHM(slot.start_time);
    if (offset(start) < now || next && offset(next.start) <= offset(start)) continue;
    next = { start, title: task?.title ?? item?.title ?? '定时事项', slot, block: null };
  }
  return next;
}

export function overduePlanChecks(view: DayView, now: Date) {
  const cut = view.cut_hour;
  const book = dayKeyFor(now, cut);
  const carry = view.date === addDays(book, -1);
  if (view.date !== book && !carry) return [];
  const plans = [...view.blocks.filter(block => block.kind === 'plan'), ...view.list_rows];
  return plans.flatMap(({ slot, item }) => {
    if (!slot?.start_time || slot.id === view.timer?.slot_id || !item || !needsPlanCheck(item)) return [];
    const due = planCheckAt(slot, cut);
    if (!due || due > now || carry && dayKeyFor(due, cut) !== book) return [];
    if (view.settled && (!view.confirmedAt || due.getTime() <= Date.parse(view.confirmedAt))) return [];
    return [{ slot, item, due: due.getTime() }];
  }).sort((a, b) => b.due - a.due);
}

const timerDay = (t: TimerState, cut: number): string => t.date ?? dayKeyFor(new Date(t.started_at), cut);
const timerBelongsTo = (t: TimerState, date: string, cut: number): boolean => timerDay(t, cut) === date;

export interface QuickDraft {
  parse: QuickParse;
  preview: string;
  date: string;
  calendar_date: string | null;
  cut_hour: number;
}

/** 账本归属按开始时间划分，能否补记还要看实际结束时间。 */
export function quickLogTiming(draft: Pick<QuickDraft, 'date' | 'calendar_date' | 'cut_hour'>,
  start: number | null, end: number | null, now = new Date()): { date: string; future: boolean } {
  const wall = localISODate(now);
  const currentBook = dayKeyFor(now, draft.cut_hour);
  if (start == null) return { date: draft.date, future: draft.date > currentBook };
  const early = start < draft.cut_hour * 60;
  const startDay = draft.calendar_date ?? (early && draft.date === currentBook ? wall : early ? addDays(draft.date, 1) : draft.date);
  const date = early ? addDays(startDay, -1) : startDay;
  const endAt = end == null ? start : end < start ? end + 1440 : end;
  const endDay = addDays(startDay, Math.floor(endAt / 1440));
  return { date, future: endDay > wall || (endDay === wall && endAt % 1440 > nowMinutes(now)) };
}

/** 补记的解析预览（design §2：解析失败也要能手动改时段，不许只说「无法识别」） */
export async function quickDraft(text: string, date: string): Promise<QuickDraft> {
  const cut = await cutHour();
  const now = new Date();
  const wallDate = localISODate(now);
  const ledger = dayKeyFor(now, cut);
  const first = parseQuick(text, date === ledger ? nowMinutes(now) : undefined, wallDate);
  const parse = first.day_offset != null && first.day_offset !== 0 && date === ledger
    ? parseQuick(text, undefined, wallDate)
    : first;
  const explicitDay = parse.day_offset == null ? null : addDays(wallDate, parse.day_offset);
  const recentStart = parse.anchored && parse.end_min != null && parse.minutes != null
    ? addDays(wallDate, Math.floor((parse.end_min - parse.minutes) / 1440))
    : null;
  const calendarDate = explicitDay ?? recentStart;
  const timing = quickLogTiming({ date: explicitDay ?? date, calendar_date: calendarDate, cut_hour: cut }, parse.start_min, parse.end_min, now);
  return { parse, preview: quickPreviewLabel(parse), date: timing.date, calendar_date: calendarDate, cut_hour: cut };
}

type PlannedTaskChoice = Pick<TaskRow, 'id' | 'title'>;

/** 手动选择和建议从对应账本的有效排期取候选。 */
export async function plannedTaskChoices(date: string): Promise<PlannedTaskChoice[]> {
  const slots = await byIndex('plan_slot', 'by_date', date);
  const ids = new Set(slots.flatMap(slot => slot.source === 'manual' && slot.task_id && !slot.shifted_to_date ? [slot.task_id] : []));
  const tasks = await Promise.all([...ids].map(id => get('task', id)));
  return tasks.flatMap(task => task && !task.deadline_completed_on && task.state !== 'dropped' ? [{ id: task.id, title: task.title }] : []);
}

export function exactPlannedTask(title: string, choices: readonly PlannedTaskChoice[]): PlannedTaskChoice | null {
  const name = normalize(title);
  if (!name) return null;
  const matches = choices.filter(task => normalize(task.title) === name);
  return matches.length === 1 ? matches[0] : null;
}

export interface QuickInput { routine_id?: string | null; date: string; text: string; start_min: number | null; end_min: number | null; minutes: number; task_id: string | null; kind?: LogEntryRow['kind'] }

export function validManualLogMinutes(minutes: number): boolean {
  return Number.isInteger(minutes) && minutes >= 1 && minutes <= MINUTES_PER_DAY;
}

/** 落一条实录：没时段也收（minutes 还在），但它在轴上不可见——不编一个假时段（analytics §3.0.1） */
function quickLogRow(i: QuickInput): LogEntryRow {
  const now = new Date().toISOString();
  return {
    id: 'l_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    date: i.date, task_id: i.task_id, routine_id: i.routine_id ?? null,
    start_time: i.start_min == null ? null : toHM(i.start_min),
    end_time: i.end_min == null ? null : toHM(i.end_min % 1440),
    minutes: Math.max(1, i.minutes), kind: i.kind ?? 'work',
    note: i.text || null, source: 'manual', confidence: 1, late_entry: 1,
    created_at: now, updated_at: now,
  };
}

export async function commitQuickLog(i: QuickInput): Promise<{ log: LogEntryRow; revert: () => Promise<void> }> {
  if (!validManualLogMinutes(i.minutes)) throw new RangeError('时长须为 1 至 1440 分钟');
  const row = quickLogRow(i);
  await put('log_entry', row);
  return { log: row, revert: async () => { await del('log_entry', row.id); } };
}

/** 从清单补记时，计划钟点属于这本账的时间窗口。 */
export async function recordListLog(row: ListRow, minutes: number) {
  if (!validManualLogMinutes(minutes)) throw new RangeError('时长须为 1 至 1440 分钟');
  const { slot, task } = row;
  const start = slot.start_time == null ? null : parseHM(slot.start_time);
  const end = start == null ? null : start + minutes;
  const cut = await cutHour();
  const calendarDate = start != null && start < cut * 60 ? addDays(slot.date, 1) : slot.date;
  if (quickLogTiming({ date: slot.date, calendar_date: calendarDate, cut_hour: cut }, start, end).future) return null;
  return commitQuickLog({
    date: slot.date, text: task?.title ?? slot.due_hint ?? '没写名字的一段',
    start_min: start, end_min: end, minutes, task_id: slot.task_id,
  });
}

/** 改一条实录的时长/时段：只动写进来的那几个字段，撤销还原整行 */
export async function editLog(id: string, patch: Partial<LogEntryRow>): Promise<(() => Promise<void>) | null> {
  const change = await transact(['log_entry','diff_report'], 'readwrite', async tx => {
    const store = tx.objectStore('log_entry');
    const before = await store.get(id);
    if (!before) return null;
    const next: LogEntryRow = { ...before, ...patch, id, updated_at: new Date().toISOString() };
    if (patch.start_time != null && patch.end_time != null) {
      const d = parseHM(patch.end_time) - parseHM(patch.start_time);
      next.minutes = d > 0 ? d : d + 1440;
    }
    await store.put(next);
    await markReportsChanged(tx, before.date, next.date);
    return { before, next };
  });
  if (!change) return null;
  return () => transact(['log_entry','diff_report'], 'readwrite', async tx => {
    const store = tx.objectStore('log_entry');
    if (JSON.stringify(await store.get(id)) !== JSON.stringify(change.next)) return;
    await store.put(change.before);
    await markReportsChanged(tx, change.before.date, change.next.date);
  });
}

export async function deleteLog(id: string): Promise<{ log: LogEntryRow; revert: () => Promise<void> } | null> {
  const cur = await transact(['log_entry', 'diff_report'], 'readwrite', async tx => {
    const store = tx.objectStore('log_entry');
    const log = await store.get(id);
    if (!log || (await tx.objectStore('diff_report').get(log.date))?.confirmed_at) return null;
    await store.delete(id);
    await markReportsChanged(tx, log.date);
    return log;
  });
  if (!cur) return null;
  return { log: cur, revert: async () => { await put('log_entry', cur); } };
}


/**
 * 点空隙排一件事：空隙只回答「从几点起」，不回答「这件事多久」。
 * 拿空隙长度当事务时长，就是系统替用户编了一个他没填过的数（也正是「加东西互相覆盖」的来源）。
 * 不填时长 → anchor：钉在钟点上，散会/做完之后再来记实际花了多久。
 */
export async function fillGap(date: string, start_min: number, task_id: string, minutes: number | null = null): Promise<{ slot: PlanSlotRow; revert: () => Promise<void> } | null> {
  const r = await planTask(task_id, date, {
    start_time: toHM(start_min),
    end_time: minutes ? toHM(start_min + minutes) : null,
    minutes,
  });
  if (!r.ok || !r.slot) return null;
  const slot = r.slot;
  return { slot, revert: r.revert ?? (async () => { await del('plan_slot', slot.id); }) };
}

/**
 * 给一格计划补个名字：没绑事务的格子此前只顶着「没绑事务的时段」这句死文案，改不了也说不清。
 * 新建一条事务再绑上去，撤销要把刚建的事务一起收掉，别留一条没人认领的事。
 */
export async function nameSlot(slotId: string, title: string): Promise<{ task: TaskRow; revert: () => Promise<void> } | null> {
  const slot = await get('plan_slot', slotId);
  const text = title.trim();
  if (!slot || !text) return null;
  const created = await createTask({ title: text, origin: 'manual' });
  const before = { ...slot };
  await put('plan_slot', asSlot({ ...slot, task_id: created.row.id, updated_at: new Date().toISOString() }));
  return {
    task: created.row,
    revert: async () => { await del('task', created.row.id); await put('plan_slot', asSlot(before)); },
  };
}

/**
 * 删除未结账计划并清掉这格的判定。当天及之后没有其他计划时，把事务收起来；
 * 历史格子、实录和拆分出来的事务仍保留各自的记录。
 */
export async function purgeSlot(id: string): Promise<{ slot: PlanSlotRow; revert: () => Promise<void> } | null> {
  const result = await transact(['plan_slot', 'outcome', 'task', 'diff_report', 'setting'], 'readwrite', async tx => {
    if (parseTimer((await tx.objectStore('setting').get(TIMER_KEY))?.value)?.slot_id === id) return null;
    const slots = tx.objectStore('plan_slot');
    const cur = await slots.get(id);
    if (!cur || (await tx.objectStore('diff_report').get(cur.date))?.confirmed_at) return null;
    const outcomes = tx.objectStore('outcome');
    const outcome = await outcomes.get(id);
    await slots.delete(id);
    if (outcome) await outcomes.delete(id);

    const tasks = tx.objectStore('task');
    const remaining = cur.task_id ? await slots.index('by_task').getAll(cur.task_id) : [];
    const task = cur.task_id && !remaining.some(slot => slot.date >= cur.date) ? await tasks.get(cur.task_id) : undefined;
    const before = task && (task.state === 'ready' || task.state === 'doing' || task.state === 'vague') ? task : undefined;
    if (before) await tasks.put({ ...before, state: 'someday', updated_at: new Date().toISOString() });
    await markReportsChanged(tx, cur.date);
    await tx.objectStore('setting').put({key:trashKey(id),value:JSON.stringify({cur,outcome,before,expires:Date.now()+30*86400000})});
    return cur;
  });
  if (!result) return null;
  return { slot: result, revert: async () => {
    try { await restoreRemoved(id); } catch { /* 结账或排期变化后不覆盖新记录。 */ }
  } };
}

async function updateSlot(id: string, fields: (slot: PlanSlotRow, cut: number) => Partial<PlanSlotRow> | null) {
  const stores = ['plan_slot', 'setting', 'diff_report'] as const;
  const change = await transact([...stores], 'readwrite', async tx => {
    const settings = tx.objectStore('setting');
    if (parseTimer((await settings.get(TIMER_KEY))?.value)?.slot_id === id) return null;
    const plans = tx.objectStore('plan_slot');
    const current = await plans.get(id);
    if (!current || current.shifted_to_date || (await tx.objectStore('diff_report').get(current.date))?.confirmed_at) return null;
    const patch = fields(current, Number((await settings.get('day_cut_hour'))?.value ?? 4));
    if (!patch) return null;
    const stamp = new Date().toISOString();
    const next = asSlot({ ...current, ...patch, updated_at: stamp, reminder_revision: stamp });
    const same = await plans.index('uq').getKey(next.uq_key);
    if (same && same !== id) return null;
    await plans.put(next);
    await markReportsChanged(tx, current.date);
    return { before: current, next };
  });
  if (!change) return null;
  const { before, next } = change;
  return () => transact([...stores], 'readwrite', async tx => {
    if (parseTimer((await tx.objectStore('setting').get(TIMER_KEY))?.value)?.slot_id === id) return;
    const plans = tx.objectStore('plan_slot');
    const current = await plans.get(id);
    if (!current || current.shifted_to_date || (await tx.objectStore('diff_report').get(before.date))?.confirmed_at) return;
    const same = await plans.index('uq').getKey(before.uq_key);
    if (same && same !== id) return;
    // 仅撤销本次时间调整，保留之后独立设置的优先级、提醒和相关版本。
    if (current.updated_at !== next.updated_at || current.uq_key !== next.uq_key ||
        current.end_time !== next.end_time || current.minutes !== next.minutes ||
        current.planned_mode !== next.planned_mode) return;
    const restored = { ...before, priority: current.priority, remind_at: current.remind_at,
      reminder_revision: current.reminder_revision === next.reminder_revision
        ? before.reminder_revision : current.reminder_revision };
    await plans.put(restored);
    await markReportsChanged(tx, before.date);
  });
}

export async function editSlot(id: string, patch: Partial<PlanSlotRow>): Promise<() => Promise<void>> {
  const undo = await updateSlot(id, () => patch);
  if (!undo) throw new Error('正在计时或计划已变化，无法调整');
  return undo;
}

/** 允许跨午夜，不能越过本账本的日切线。 */
export function stepSlot(id: string, delta: number) {
  return updateSlot(id, (slot, cut) => slot.start_time ? stepRange(slot.start_time, slot.end_time, delta, cut) : null);
}

/** 清单轨 → 给了时段就升格成时间轴块；反向的「降回清单」把时段擦掉而不是删条目 */
export const promoteSlot = (id: string, start_min: number, minutes: number) =>
  editSlot(id, { planned_mode: 'timed', start_time: toHM(start_min), end_time: toHM(start_min + minutes), minutes });
export const demoteSlot = (id: string) => editSlot(id, { planned_mode: 'list', start_time: null, end_time: null });

/**
 * 只钉钟点、不划区间（「下午两点开会」）：会开多久当场不知道，散会时再记。
 * 这是用户 11-24 口径的正面落地——计划里那个从来没填过的时长，本来就不该由系统代填。
 */
export const pinSlot = (id: string, start_min: number | null) =>
  start_min == null
    ? editSlot(id, { planned_mode: 'list', start_time: null, end_time: null })
    : editSlot(id, { planned_mode: 'anchor', start_time: toHM(start_min), end_time: null });

/**
 * 顺延保留原日的对账凭据，执行计划只在目标日显示。
 */
export async function shiftSlotToDate(slotId: string, toDate: string): Promise<{ copy: PlanSlotRow; revert: () => Promise<void> } | null> {
  if (!isValidDate(toDate)) return null;
  const result = await transact(['plan_slot', 'task', 'diff_report','setting'], 'readwrite', async tx => {
    if (parseTimer((await tx.objectStore('setting').get(TIMER_KEY))?.value)?.slot_id === slotId) return null;
    const slots = tx.objectStore('plan_slot');
    const cur = await slots.get(slotId);
    if (!cur || cur.date >= toDate || cur.shifted_to_date || (await tx.objectStore('diff_report').get(toDate))?.confirmed_at) return null;
    const later = await slots.index('by_date').getAll(IDBKeyRange.lowerBound(cur.date, true));
    if (later.some(slot => slot.shifted_from_id === cur.id)) return null;
    const now = new Date().toISOString();
    const copy = asSlot({ ...cur, id: 'p_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      date: toDate, shifted_from_id: cur.id, created_at: now, updated_at: now });
    if (await slots.index('uq').getKey(copy.uq_key)) return null;
    await slots.add(copy);
    await slots.put({ ...cur, shifted_to_date: toDate });
    const tasks = tx.objectStore('task');
    const task = cur.task_id ? await tasks.get(cur.task_id) : undefined;
    if (task) await tasks.put({ ...task, shift_count: task.shift_count + 1, updated_at: now });
    await markReportsChanged(tx, cur.date, toDate);
    return { copy, sourceDate: cur.date, incremented: !!task };
  });
  if (!result) return null;
  const { copy, sourceDate, incremented } = result;
  return { copy, revert: () => transact(['plan_slot', 'task', 'diff_report', 'outcome', 'log_entry', 'setting'], 'readwrite', async tx => {
    if (parseTimer((await tx.objectStore('setting').get(TIMER_KEY))?.value)?.slot_id === copy.id) return;
    const slots = tx.objectStore('plan_slot');
    const source = await slots.get(slotId);
    const target = await slots.get(copy.id);
    if (source?.shifted_to_date !== toDate || JSON.stringify(target) !== JSON.stringify(copy) ||
      (await tx.objectStore('diff_report').get(toDate))?.confirmed_at || await tx.objectStore('outcome').get(copy.id)) return;
    if (copy.task_id && (await tx.objectStore('log_entry').index('by_task').getAll(copy.task_id)).some(log => log.date === toDate)) return;
    await slots.delete(copy.id);
    const { shifted_to_date: _moved, ...restored } = source;
    await slots.put(restored);
    if (incremented && copy.task_id) {
      const tasks = tx.objectStore('task');
      const current = await tasks.get(copy.task_id);
      if (current) await tasks.put({ ...current, shift_count: Math.max(0, current.shift_count - 1), updated_at: new Date().toISOString() });
    }
    await markReportsChanged(tx, sourceDate, toDate);
  }) };
}

export async function dropTask(taskId: string): Promise<() => Promise<void>> {
  const t = await get('task', taskId);
  if (!t) return async () => {};
  const before = t;
  await put('task', { ...t, state: 'dropped', updated_at: new Date().toISOString() });
  return async () => { await put('task', before); };
}

/** 「这次停开」是底图层的取消，不动事务状态（design §6.7 的三个 dropped 不许混用） */
export async function cancelInstance(date: string, routineId: string): Promise<() => Promise<void>> {
  const r = await get('routine', routineId);
  if (!r) return async () => {};
  const before = { ...r };
  const cancel_dates = r.cancel_dates.includes(date) ? r.cancel_dates : [...r.cancel_dates, date];
  await put('routine', { ...r, cancel_dates, updated_at: new Date().toISOString() });
  return async () => { await put('routine', before); };
}

/**
 * 一批格子一起挪到某天：原日保留对账记录，撤销按相反顺序整批收回。
 * 今日页「把没做成的都挪到今晚」走这一条，免得点一次写十次、撤销只撤掉最后一条。
 */
export async function shiftManyToDate(ids: string[], toDate: string): Promise<{ moved: number; revert: () => Promise<void> } | null> {
  const steps: { copy: PlanSlotRow; revert: () => Promise<void> }[] = [];
  for (const id of ids) {
    const r = await shiftSlotToDate(id, toDate);
    if (r) steps.push(r);
  }
  if (!steps.length) return null;
  return { moved: steps.length, revert: async () => { for (const s of [...steps].reverse()) await s.revert(); } };
}

export async function startTimer(slotId: string): Promise<TimerState | null> {
  return transact(['setting', 'plan_slot', 'task'], 'readwrite', async tx => {
    const settings = tx.objectStore('setting');
    if (parseTimer((await settings.get(TIMER_KEY))?.value)) return null;
    const slot = await tx.objectStore('plan_slot').get(slotId);
    if (!slot || slot.shifted_to_date) return null;
    const task = slot.task_id ? await tx.objectStore('task').get(slot.task_id) : null;
    if (task?.deadline_completed_on || task?.finished_book || task?.hold) return null;
    const instant = new Date();
    const cut = Number((await settings.get('day_cut_hour'))?.value ?? '4');
    const timer: TimerState = {
      slot_id: slot.id, task_id: slot.task_id, title: task?.title ?? '没绑事务的时段',
      started_min: nowMinutes(instant), started_at: instant.toISOString(), date: dayKeyFor(instant, cut),
    };
    await settings.put({ key: TIMER_KEY, value: JSON.stringify(timer) });
    return timer;
  });
}

function parts(t:TimerState,now:number):[number,number][] {
  const done = t.segments ?? [];
  return t.paused ? done : [...done,[t.resumed ?? Date.parse(t.started_at),now]];
}

export function elapsedMinutes(t:TimerState,now=Date.now()) {
  return Math.floor(parts(t,now).reduce((sum,[a,b]) => sum+Math.max(0,b-a),0)/60000);
}

export async function pauseTimer(timer:TimerState) {
  const updated = await transact(['setting'],'readwrite',async tx=>{
    const store = tx.objectStore('setting');
    if ((await store.get(TIMER_KEY))?.value !== JSON.stringify(timer)) return null;
    const now = Date.now();
    const value = JSON.stringify(timer.paused ? {...timer,paused:false,resumed:now}
      : {...timer,paused:true,segments:parts(timer,now)});
    await store.put({key:TIMER_KEY,value});
    return value;
  });
  if (!updated) return null;
  return () => transact(['setting'],'readwrite',async tx=>{
    const store = tx.objectStore('setting');
    if ((await store.get(TIMER_KEY))?.value === updated) await store.put({key:TIMER_KEY,value:JSON.stringify(timer)});
  });
}

export async function cancelTimer(timer: TimerState): Promise<void> {
  await transact(['setting'], 'readwrite', async tx => {
    const settings = tx.objectStore('setting');
    const current = parseTimer((await settings.get(TIMER_KEY))?.value);
    if (JSON.stringify(current) === JSON.stringify(timer)) await settings.delete(TIMER_KEY);
  });
}

export async function discardTimer(timer: TimerState) {
  const canceled = await transact(['setting'], 'readwrite', async tx => {
    const settings = tx.objectStore('setting');
    const current = parseTimer((await settings.get(TIMER_KEY))?.value);
    if (JSON.stringify(current) !== JSON.stringify(timer)) return false;
    await settings.delete(TIMER_KEY);
    return true;
  });
  if (!canceled) return null;
  return () => transact(['setting','plan_slot','task'], 'readwrite', async tx => {
    const settings = tx.objectStore('setting');
    const slot = await tx.objectStore('plan_slot').get(timer.slot_id);
    if (!slot || slot.shifted_to_date || await settings.get(TIMER_KEY)) return;
    if (slot.task_id && (await tx.objectStore('task').get(slot.task_id))?.deadline_completed_on) return;
    await settings.put({key:TIMER_KEY,value:JSON.stringify(timer)});
  });
}

/** 停止即入账，不再弹确认（design §2「记一件事的实际」2 tap） */
export async function stopTimer(): Promise<{ log: LogEntryRow; minutes: number; revert: () => Promise<void> } | null> {
  const rows = await transact(['setting', 'log_entry', 'diff_report'], 'readwrite', async tx => {
    const settings = tx.objectStore('setting');
    const st = parseTimer((await settings.get(TIMER_KEY))?.value);
    if (!st) return null;
    const cut = Number((await settings.get('day_cut_hour'))?.value ?? '4');
    const intervals = parts(st,Date.now());
    const makeRow = (day: string, start: number, length: number) => quickLogRow({
      date: day, text: st.title, start_min: start, end_min: start + length, minutes: length, task_id: st.task_id,
    });
    const logs: LogEntryRow[] = [];
    // 累计后再取整，防止反复暂停时每段多算一分钟。
    let total = 0, recorded = 0;
    for (const [index,[a,b]] of intervals.entries()) {
      total += Math.max(0,b-a);
      const minutes = Math.max(index === intervals.length-1 ? 1 : 0,Math.round(total/60000)) - recorded;
      if (!minutes) continue;
      recorded += minutes;
      const started = new Date(a);
      if (minutes < MINUTES_PER_DAY) {
        logs.push(makeRow(index ? dayKeyFor(started,cut) : timerDay(st,cut), nowMinutes(started), minutes));
        continue;
      }
      let at = started;
      let left = minutes;
      while (left > 0) {
        const book = dayKeyFor(at, cut);
        const boundary = ledgerClockAt(addDays(book, 1), 0, cut);
        // 不让单条实录超过一圈钟面，夏令时切换日也一样。
        const size = Math.min(left, MINUTES_PER_DAY - 1, Math.max(1, Math.round((boundary.getTime() - at.getTime()) / 60000)));
        logs.push(makeRow(book, nowMinutes(at), size));
        at = new Date(at.getTime() + size * 60000);
        left -= size;
      }
    }
    if (!logs.length) return null;
    for (const log of logs) {
      log.source = 'timer';
      await tx.objectStore('log_entry').add(log);
    }
    await markReportsChanged(tx, ...logs.map(log => log.date));
    await settings.delete(TIMER_KEY);
    return logs;
  });
  if (!rows) return null;
  return { log: rows[0], minutes: rows.reduce((sum, log) => sum + log.minutes, 0),
    revert: () => transact(['log_entry', 'diff_report'], 'readwrite', async tx => {
      const store = tx.objectStore('log_entry');
      const changed: string[] = [];
      for (const row of rows) {
        if (JSON.stringify(await store.get(row.id)) !== JSON.stringify(row)) continue;
        await store.delete(row.id);
        changed.push(row.date);
      }
      await markReportsChanged(tx, ...changed);
    }) };
}

export const tomorrowOf = (date: string): string => addDays(date, 1);
