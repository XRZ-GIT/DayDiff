/**
 * diff_report / metric_bucket / metric_aspect 的读写（PRD §4.4 日终结账 + analytics §6 增量物化）。
 * 三条硬规定：
 * 1. 结账只由用户触发（点「结账」或日终提醒里确认），不自动跑；
 * 2. 重算保留结账时间，提交时一起更新日结快照和指标；
 * 3. 指标桶按 fp_l0 判等，数据没动的桶不重算，也不重复写。
 */
import type {
  DiffItem, DiffReportRow, LogEntryRow, MetricAspectRow, MetricBucketRow, OutcomeRow,
  PlanSlotRow, RoutineContext, Scope, TaskRow,
} from '../types';
import { addDays, addMonths, assertDate, dayKeyFor, rangeDates, round, weekStart } from '../core/date';
import { expandRoutine, instanceMinutes } from '../core/routine';
import type { LoopItem as OpenItem } from '../core/loops';
import { median, quantile, fp } from '../core/normalize';
import { needsPlanCheck, PLAN_CHECK_DEFERRED, settlementChecks } from '../core/plan';
import {
  isBaselineLog, isBaselineSlot, logMinutes, reconcileDay, verifyAccounts, type AccountCheck, type DayMetrics, type ReconcileInput, type ReconcileResult,
} from '../core/reconcile';
import { all, byIndex, del, get, getDb, put, settingGet, slotUqKey, transact, type DayDiffDB, type StoreName } from './db';
import type { IDBPTransaction } from 'idb';
import { returnState } from './returnState';
import { removeResolvedRollovers, undoRollover, writeRollover } from './rollover';

export interface ReconcileBundle {
  archived?: boolean;
  date: string;
  slots: PlanSlotRow[];
  storedSlots: PlanSlotRow[];
  logs: LogEntryRow[];
  tasks: TaskRow[];
  outcomes: OutcomeRow[];
  /** 底图展开出来的当日固定时段（diff 页画底图条要它） */
  baselineSlots: PlanSlotRow[];
  /** routine.id → category：底图 vs 自主日常，判定链每一层都要查得到 */
  routineCats: Record<string, string>;
}

/** 底图格按 design §3.1 现算，不落库；与种子里已写死的 routine 格按 (日期, 时段) 去重。 */
export async function baselineSlotsFor(date: string): Promise<PlanSlotRow[]> {
  return (await loadBaseline(date)).slots;
}

// 同一次读取供日常展开、归类和今日时间轴共用，不跨刷新缓存。
async function loadBaseline(date: string) {
  const [routines, anchor, week, cut, report] = await Promise.all([
    all('routine'), settingGet('anchor_date'), settingGet('week_starts_on_monday'), settingGet('day_cut_hour'), get('diff_report', date),
  ]);
  const ws = week !== '0' ? 1 : 0;
  const ctx: RoutineContext = { anchor_date: anchor || date, week_starts_on_monday: ws };
  // 这里不去重：底图是「视图层」唯一的来源（这次停开/改期要立刻在图上生效），
  // 与库里存量 routine 格的取舍交给 loadDay（那边保留真 id，裁定链才断不了）。
  const out: PlanSlotRow[] = [];
  for (const r of routines) {
    const historical = r.archived_at && (date < dayKeyFor(new Date(r.archived_at), Number(cut ?? '4')) ||
      !!report?.confirmed_at && report.confirmed_at <= r.archived_at);
    const inst = expandRoutine(historical ? { ...r, archived_at: null } : r, date, ctx);
    if (!inst) continue;
    out.push({
      id: 'base:' + date + ':' + r.id, date, task_id: null, routine_id: r.id,
      start_time: inst.start_time, end_time: inst.end_time, planned_mode: 'timed', due_hint: null,
      minutes: instanceMinutes(inst), source: 'routine', confirmed: 1, created_at: '', updated_at: '',
    });
  }
  return { slots: out, routines, report };
}

const isRoutineSlot = (s: PlanSlotRow) => s.source === 'routine';
/** 算「这类做成几件」时认的三个桶（overrun/early 也是做完了） */
const DONE_ASPECT = ['done', 'overrun', 'early'];

/** 按已判定的账本日累计，做成后重新计数。顺延和待确认各有自己的状态。 */
export async function recentMissCounts(before: string): Promise<Map<string, number>> {
  const db = await getDb();
  const [reports, rulings] = await Promise.all([
    db.getAll('diff_report', IDBKeyRange.upperBound(before, true)), all('outcome'),
  ]);
  const byTask = new Map<string, Map<string, boolean>>();
  function record(task: string | null, date: string, missed: boolean) {
    if (!task) return;
    const days = byTask.get(task) ?? new Map<string, boolean>();
    // 同一天如果其中一格做成，优先按已经做成记录。
    days.set(date, (days.get(date) ?? true) && missed);
    byTask.set(task, days);
  }
  const explicit = new Map(rulings.filter(row => row.decided_by === 'user' && row.date < before)
    .map(row => [row.plan_slot_id, row]));
  for (const report of reports) {
    if (!report.confirmed_at || report.needs_recompute) continue;
    for (const item of reportItems(report).items) {
      if (item.plan_slot_id && explicit.has(item.plan_slot_id)) continue;
      if (item.bucket === 'missed') record(item.task_id, report.date, true);
      else if (DONE_ASPECT.includes(item.bucket) || item.bucket === 'dropped') record(item.task_id, report.date, false);
    }
  }
  for (const row of explicit.values()) {
    if (row.state === 'missed') record(row.task_id, row.date, true);
    else if (row.state === 'done' || row.state === 'done_inferred' || row.state === 'dropped') record(row.task_id, row.date, false);
  }
  const counts = new Map<string, number>();
  for (const [task, days] of byTask) {
    let count = 0;
    for (const date of [...days.keys()].sort()) count = days.get(date) ? count + 1 : 0;
    if (count >= 2) counts.set(task, count);
  }
  return counts;
}

export async function loadDay(date: string): Promise<ReconcileBundle> {
  return (await loadDayData(date)).bundle;
}

export async function loadDayData(date: string) {
  assertDate(date, 'date');
  const [slots, logs, tasks, outcomes, baseline, recovery] = await Promise.all([
    byIndex('plan_slot', 'by_date', date), byIndex('log_entry', 'by_date', date), all('task'),
    all('outcome'), loadBaseline(date), returnState(),
  ]);
  const { slots: live, routines, report } = baseline;
  const past = recovery && date < recovery.book;
  const archived = report?.confirmed_at ? !!report.archived_review : !!past && date <= recovery.through;
  // 无实际活动时不追生成整天的日常。用户预先排好的独立计划仍可手动核对。
  const skipIdle = !report?.confirmed_at && past && !logs.length &&
    !outcomes.some(o => o.date === date && o.decided_by === 'user');
  const stored = new Set(slots.filter(isRoutineSlot).map(slotUqKey));
  const bundle: ReconcileBundle = {
    date,
    // 库里已有的 routine 格优先（带真 id），live 只补它缺的那些
    archived,
    slots: skipIdle ? slots.filter(s => s.source !== 'routine') : [...slots, ...live.filter(s => !stored.has(slotUqKey(s)))],
    storedSlots: slots,
    logs,
    tasks,
    outcomes: outcomes.filter(o => o.date === date),
    baselineSlots: skipIdle ? [] : live,
    routineCats: Object.fromEntries(routines.map(r => [r.id, r.category])),
  };
  return { bundle, routines, report };
}

export interface DaySettle {
  report: DiffReportRow;
  result: ReconcileResult;
  check: AccountCheck;
  /** 桶账不平：这是实现缺陷，UI 要把「合计校验」一行标红，不能悄悄吞掉 */
  accountsBroken: boolean;
  rollover?: { count: number; date: string; revert: () => Promise<void> };
}

/** 一天还开着时的证据补充：再排/交付物/后继都只看这天之后（analytics §3.0）。 */
async function gatherExtra(date: string): Promise<Pick<ReconcileInput, 'laterSlots' | 'laterLogs' | 'medianLogCnt' | 'forgetRate'>> {
  const [laterSlots, allLogs, priors] = await Promise.all([
    byIndex('plan_slot', 'by_date', IDBKeyRange.lowerBound(date, true)), all('log_entry'), all('outcome_prior'),
  ]);
  // 日期索引返回日期序，恢复原先 getAll 的主键序，保持多条顺延凭据的取舍一致。
  laterSlots.sort((a, b) => indexedDB.cmp(a.id, b.id));
  const perDay = new Map<string, number>();
  const laterLogs: LogEntryRow[] = [];
  for (const log of allLogs) {
    perDay.set(log.date, (perDay.get(log.date) ?? 0) + 1);
    if (log.date > date) laterLogs.push(log);
  }
  const prior = new Map(priors.map(p => [p.key, p.value]));
  return {
    laterSlots, laterLogs,
    medianLogCnt: median([...perDay.values()]) ?? 0,
    forgetRate: prior.get('forget_rate') ?? undefined,
  };
}

/**
 * 结账：算一遍对账 → 写 diff_report（version 自增）→ 落 metric_bucket/metric_aspect 的日桶。
 * 重算使用最新输入。较早开始的重算遇到新改动时，要重新读库。
 */
export class SettlementBlocked extends Error {}

export async function settleDay(date: string, opts: { confirm?: boolean; rolloverTo?: string; reviewAt?: Date } = {}): Promise<DaySettle> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const prev = await get('diff_report', date);
    const bundle = await loadDay(date);
    const extra = await gatherExtra(date);
    const input: ReconcileInput = {
      date, slots: bundle.slots, logs: bundle.logs, tasks: bundle.tasks,
      outcomes: bundle.outcomes, routineCats: bundle.routineCats, archived: bundle.archived, ...extra,
    };
    const calculated = reconcileDay(input);
    const check = verifyAccounts(calculated, input);
    const accountsBroken = Object.values(check).some(v => v !== 0);
    const now = new Date().toISOString();
    const confirmedAt = prev?.confirmed_at ?? (opts.confirm ? now : null);
    const to = opts.rolloverTo;
    const revised = !!opts.confirm && !!prev?.rollover_checked && !!prev.needs_recompute;
    const canCarry = !bundle.archived && !!to && !!confirmedAt && (!prev?.rollover_checked || revised) && !accountsBroken;
    const kb = Number(await settingGet('kb_version')) || null;
    const stores: StoreName[] = ['diff_report', 'metric_bucket', 'metric_aspect', 'analysis_state', 'setting'];
    if (opts.reviewAt) stores.push('reminder_fire');
    if (!prev) stores.push('plan_slot', 'log_entry', 'outcome');
    if (canCarry) {
      if (prev) stores.push('plan_slot', 'outcome', 'log_entry');
      stores.push('task');
    }
    const written = await transact(stores, 'readwrite', async tx => {
      const reports = tx.objectStore('diff_report');
      const current = await reports.get(date);
      if (current?.version !== prev?.version || current?.change_seq !== prev?.change_seq) return false;
      if (!prev) {
        const raw = await Promise.all([
          tx.objectStore('plan_slot').index('by_date').getAll(date),
          tx.objectStore('log_entry').index('by_date').getAll(date),
          tx.objectStore('outcome').getAll(),
        ]);
        const inputRows = [raw[0], raw[1], raw[2].filter(row => row.date === date)];
        if (JSON.stringify(inputRows) !== JSON.stringify([bundle.storedSlots, bundle.logs, bundle.outcomes])) return false;
      }
      if (opts.reviewAt) {
        const cut = Number((await tx.objectStore('setting').get('day_cut_hour'))?.value ?? '4');
        const reminders = await tx.objectStore('reminder_fire').index('by_date').getAll(date);
        const deferred = new Set(reminders.filter(row => row.ack && row.rule_id.startsWith(PLAN_CHECK_DEFERRED))
          .map(row => row.rule_id.slice(PLAN_CHECK_DEFERRED.length)));
        const { future, waiting } = settlementChecks(calculated.items, bundle.slots, deferred, cut, opts.reviewAt);
        if (future.size) throw new SettlementBlocked('还有计划时段未结束，结束后再结账。');
        if (waiting.size) throw new SettlementBlocked('请先确认留到结账的事项。');
      }
      const removed = canCarry && revised ? await removeResolvedRollovers(tx, date, to, calculated.items) : new Set<string>();
      const alreadyUnfinished = revised ? new Set(reportItems(prev!).items.filter(item => item.bucket === 'missed' || item.bucket === 'partial')
        .map(item => item.plan_slot_id)) : new Set();
      const moves = canCarry ? await writeRollover(tx, date, to,
        calculated.items.filter(item => !alreadyUnfinished.has(item.plan_slot_id)), now) : [];
      const moved = new Set(moves.flatMap(move => move.sources.map(slot => slot.id)));
      const result = !moves.length && !removed.size ? calculated : {
        ...calculated,
        items: calculated.items.map(item => item.plan_slot_id && moved.has(item.plan_slot_id)
          ? { ...item, shifted_to: to } : item.plan_slot_id && removed.has(item.plan_slot_id)
            ? { ...item, shifted_to: undefined } : item),
      };
      const report: DiffReportRow = {
        date,
        planned_min: result.metrics.planned_min,
        excluded_min: result.metrics.excluded_min,
        unknown_min: result.metrics.unknown_min,
        actual_min: result.metrics.actual_min,
        items_json: JSON.stringify(result.items),
        unplanned_json: JSON.stringify(result.unplanned),
        metrics_json: JSON.stringify(result.metrics),
        narrative: prev?.confirmed_at ? prev.narrative : result.narrative,
        confirmed_at: confirmedAt,
        archived_review: bundle.archived || undefined,
        rollover_checked: canCarry || prev?.rollover_checked ? true : undefined,
        change_seq: prev?.change_seq ?? 0,
        version: (prev?.version ?? 0) + 1,
        created_at: prev?.created_at ?? now,
      };
      report.snapshot_fp = snapshotFingerprint(report);
      await reports.put(report);
      await tx.objectStore('metric_bucket').put(dayBucket(report, result.metrics, bundle.logs.length, kb));
      await replaceAspectRows(tx, 'day', date, [{ items: result.items, m: result.metrics }]);
      await markRollupsChanged(tx, date);
      return { report, result, moves };
    });
    if (written) {
      const { report, result, moves } = written;
      const rollover = to && moves.length ? { count: moves.length, date: to, revert: async () => {
        if (await undoRollover(date, moves)) await recomputeDay(date);
      } } : undefined;
      return { report, result, check, accountsBroken, rollover };
    }
  }
  throw new Error('这天的记录刚有变动，请再重算一次');
}

export async function readDayReport(date: string): Promise<DiffReportRow | undefined> {
  return get('diff_report', date);
}

/** 用户结账时，续排到下一本仍可使用的账。 */
export function confirmDay(date: string, book: string, reviewAt?: Date): Promise<DaySettle> {
  const next = addDays(date, 1);
  return settleDay(date, { confirm: true, rolloverTo: next >= book ? next : undefined, reviewAt });
}

/** 兼容升级前已经结过的上一日，其他历史日期只在用户核对时处理。 */
export async function rolloverYesterday(book: string): Promise<DaySettle['rollover']> {
  const day = addDays(book, -1);
  const report = await readDayReport(day);
  if (!report?.confirmed_at || report.rollover_checked || report.needs_recompute) return;
  return (await settleDay(day, { rolloverTo: book })).rollover;
}

/** 重算一天但不写 confirmed_at：数据变了（补记、改判）之后 UI 调它刷新展示 */
export const recomputeDay = (date: string) => settleDay(date, { confirm: false });

export async function recomputeConfirmedDays(start: string, end: string, book?: string): Promise<number> {
  const dates = (await rangeReports(start, end)).filter(r => r.confirmed_at && (r.needs_recompute || r.change_seq == null));
  for (const report of dates) {
    if (book && report.needs_recompute) await confirmDay(report.date, book);
    else await recomputeDay(report.date);
  }
  return dates.length;
}

const bucketStartFor = (scope: Scope, date: string, monday: boolean): string => {
  if (scope === 'day') return date;
  if (scope === 'week') return weekStart(date, monday);
  if (scope === 'month') return date.slice(0, 7) + '-01';
  return date.slice(0, 4) + '-01-01';
};

const snapshotFingerprint = (r: DiffReportRow): string => fp([r.items_json, r.unplanned_json, r.metrics_json]);
const fingerprint = (reports: DiffReportRow[]): string =>
  fp(reports.map(r => [r.date, r.snapshot_fp ?? snapshotFingerprint(r), !!r.confirmed_at, !!r.needs_recompute]));

export interface BucketWrite {
  scope: Scope;
  bucket_start: string;
  stale: boolean;
  row: MetricBucketRow | null;
}

/**
 * 物化一个桶。日桶每次结账都重写；周/月/年只在指纹变了时重算（analytics §6 的增量口径）。
 * 聚合方式：把区间内每个已结账的日报告按桶加总，不重新匹配一遍——日对账已经做完了。
 */
export async function materializeBucket(scope: Scope, bucketStart: string): Promise<BucketWrite> {
  const end = scope === 'day' ? bucketStart : scope === 'week' ? addDays(bucketStart, 6)
    : addDays(addMonths(bucketStart, scope === 'month' ? 1 : 12), -1);
  const reports = (await rangeReports(bucketStart, end)).filter(r => r.confirmed_at);
  if (!reports.length) return { scope, bucket_start: bucketStart, stale: true, row: null };
  const l0 = fingerprint(reports);
  const key: [string, string] = [scope, bucketStart];
  const existing = await get('metric_bucket', key);
  // 老桶行没有件数三列（11-26 之前算的），fp 没变也得重算一次，否则报告上的件数永远是 0
  if (existing && existing.fp_l0 === l0 && existing.completion_evidence != null) {
    return { scope, bucket_start: bucketStart, stale: false, row: existing };
  }
  const dates = rangeDates(bucketStart, end);
  const rows = reports.map(r => ({ items: JSON.parse(r.items_json) as DiffItem[], m: JSON.parse(r.metrics_json) as DayMetrics }));
  const kb = Number((await settingGet('kb_version')) || 0) || null;
  const row = combineReports(scope, bucketStart, dates, reports, rows, l0, kb);
  await transact(['metric_bucket', 'metric_aspect'], 'readwrite', async tx => {
    await tx.objectStore('metric_bucket').put(row);
    await replaceAspectRows(tx, scope, bucketStart, rows);
  });
  return { scope, bucket_start: bucketStart, stale: false, row };
}

interface DayRowSet { items: DiffItem[]; m: DayMetrics }

const sumBy = <X,>(xs: X[], pick: (x: X) => number): number => xs.reduce((s, x) => s + pick(x), 0);

/** 周/月/年 = 已结账日桶的加总，比率一律用汇总后的分子分母重算，不平均日比率（S8 的「平均数的平均数」陷阱） */
function combineReports(
  scope: Scope, bucketStart: string, dates: string[], reports: DiffReportRow[], rows: DayRowSet[], l0: string,
  kbVersion: number | null,
): MetricBucketRow {
  const planned = sumBy(rows, r => r.m.planned_min);
  const itemOwn = sumBy(rows, r => (r.m.item_own_cnt ?? 0));
  const itemSettled = sumBy(rows, r => (r.m.item_settled_cnt ?? 0));
  const plannedWork = sumBy(rows, r => r.m.planned_work_min);
  // 日比率不能平均，用「比率 × 分母」还原出分子再加总（analytics §S8 的反平均陷阱）
  const doneWork = sumBy(rows, r => (r.m.adherence ?? 0) * r.m.planned_work_min);
  const done = sumBy(rows, r => r.m.done_min);
  const ratioPerDay = rows.filter(r => r.m.planned_min > 0).map(r => r.m.actual_min / r.m.planned_min);
  return {
    scope, bucket_start: bucketStart,
    planned_min: planned, done_min: done,
    missed_min: sumBy(rows, r => r.m.missed_min),
    baseline_min: sumBy(rows, r => r.m.baseline_min),
    unknown_min: sumBy(rows, r => r.m.unknown_min),
    excluded_min: sumBy(rows, r => r.m.excluded_min),
    excluded_cnt: sumBy(rows, r => r.m.excluded_cnt),
    unplanned_min: sumBy(rows, r => r.m.unplanned_min),
    adherence: plannedWork > 0 ? round(doneWork / plannedWork, 4) : null,
    ratio_median: ratioPerDay.length ? round(quantile(ratioPerDay, 0.5) ?? 0, 4) : null,
    planned_cnt: sumBy(rows, r => r.m.planned_cnt),
    done_cnt: sumBy(rows, r => r.m.done_cnt),
    item_planned_cnt: sumBy(rows, r => r.m.item_planned_cnt ?? 0),
    item_done_cnt: sumBy(rows, r => r.m.item_done_cnt ?? 0),
    item_own_cnt: sumBy(rows, r => r.m.item_own_cnt ?? 0),
    item_settled_cnt: sumBy(rows, r => r.m.item_settled_cnt ?? 0),
    missed_cnt: sumBy(rows, r => r.m.missed_cnt),
    unknown_cnt: sumBy(rows, r => r.m.unknown_cnt),
    shift_max: Math.max(0, ...rows.map(r => r.m.shift_cnt)),
    log_cnt: reports.length,
    // 闸门 0 按件数：结没结账和事情长短无关（11-26 口径），与日桶同一把尺子
    record_trust: itemOwn > 0 ? Math.min(1, round(itemSettled / itemOwn, 4)) : null,
    completion_evidence: !reports.some(r => r.needs_recompute) && rows.some(r => r.m.actual_min > 0 || r.m.score_gate === 'ok'),
    coverage: round(reports.length / dates.length, 4),
    kb_version: kbVersion,
    fp_l0: l0,
    computed_at: new Date().toISOString(),
  };
}

/** aspect 维：同一桶下按顶层维度切一刀，未归类单独一列（S1 的「投入都在哪」靠它，不能把没归类的当成 0） */
async function replaceAspectRows(
  tx: IDBPTransaction<DayDiffDB, StoreName[], 'readwrite'>,
  scope: Scope, bucketStart: string, rows: DayRowSet[],
): Promise<void> {
  const acc = new Map<string, { planned: number; done: number; missed: number; actual: number; n: number; planned_cnt: number; done_cnt: number }>();
  let unclassified = 0;
  for (const r of rows) {
    for (const it of r.items) {
      const key = it.aspect_top ?? '__none__';
      if (!it.aspect_top) unclassified += it.planned_min;
      const cur = acc.get(key) ?? { planned: 0, done: 0, missed: 0, actual: 0, n: 0, planned_cnt: 0, done_cnt: 0 };
      cur.planned += it.planned_min;
      cur.actual += it.actual_min;
      if (it.bucket === 'done' || it.bucket === 'overrun' || it.bucket === 'early') cur.done += it.actual_min;
      if (it.bucket === 'missed') cur.missed += it.planned_min;
      if (it.plan_slot_id) {
        cur.planned_cnt += 1;
        if (DONE_ASPECT.includes(it.bucket)) cur.done_cnt += 1;
      }
      cur.n += 1;
      acc.set(key, cur);
    }
  }
  const out: MetricAspectRow[] = [...acc.entries()].map(([aspect, v]) => ({
    scope, bucket_start: bucketStart, aspect,
    planned_min: v.planned, done_min: v.done, missed_min: v.missed,
    adherence: v.planned > 0 ? round(v.done / v.planned, 4) : null,
    planned_cnt: v.planned_cnt, done_cnt: v.done_cnt,
    n: v.n, unclassified_min: aspect === '__none__' ? 0 : unclassified,
    fp_l0: fp(scope + bucketStart + aspect + v.planned + v.actual),
  }));
  const store = tx.objectStore('metric_aspect');
  for (const key of await store.index('by_bucket').getAllKeys([scope, bucketStart])) await store.delete(key);
  for (const row of out) await store.put(row);
}

/** 日桶：结账时重写；周/月/年由报告页按需 materializeBucket */
function dayBucket(report: DiffReportRow, m: DayMetrics, logCount: number, kb: number | null): MetricBucketRow {
  return {
    scope: 'day', bucket_start: report.date,
    planned_min: m.planned_min, done_min: m.done_min, missed_min: m.missed_min, baseline_min: m.baseline_min,
    unknown_min: m.unknown_min, excluded_min: m.excluded_min, excluded_cnt: m.excluded_cnt,
    unplanned_min: m.unplanned_min,
    adherence: m.adherence == null ? null : round(m.adherence, 4),
    ratio_median: m.planned_min > 0 ? round(m.actual_min / m.planned_min, 4) : null,
    planned_cnt: m.planned_cnt, done_cnt: m.done_cnt, missed_cnt: m.missed_cnt, unknown_cnt: m.unknown_cnt,
    item_planned_cnt: m.item_planned_cnt, item_done_cnt: m.item_done_cnt,
    item_own_cnt: m.item_own_cnt, item_settled_cnt: m.item_settled_cnt,
    shift_max: m.shift_cnt, log_cnt: logCount,
    record_trust: m.record_trust == null ? null : round(m.record_trust, 4),
    completion_evidence: m.actual_min > 0 || m.score_gate === 'ok',
    coverage: logCount > 0 ? 1 : 0,
    kb_version: kb, fp_l0: fingerprint([report]), computed_at: new Date().toISOString(),
  };
}

/**
 * 结账后把受影响的周/月/年标脏（analysis_state 主键就是 scope，一行一档）：
 * analyzed_through 退到受影响那个桶的前一天、last_fp 记 'dirty'，探测器与报告页下次进来就从那儿往后重算。
 * 物化缓存本身在 metric_bucket.fp_l0 上，两件事不要混为一谈。
 */
export async function invalidateRollups(date: string): Promise<void> {
  await transact(['analysis_state', 'setting'], 'readwrite', tx => markRollupsChanged(tx, date));
}

async function markRollupsChanged(tx: IDBPTransaction<DayDiffDB, StoreName[], 'readwrite'>, date: string): Promise<void> {
  const now = new Date().toISOString();
  const store = tx.objectStore('analysis_state');
  const monday = (await tx.objectStore('setting').get('week_starts_on_monday'))?.value !== '0';
  for (const scope of ['week', 'month', 'year'] as Scope[]) {
    await store.put({ scope, analyzed_through: addDays(bucketStartFor(scope, date, monday), -1), last_fp: 'dirty', updated_at: now });
  }
}

/**
 * 用户对一条计划的裁定（analytics §3.0 信号表最后一行：显式确认覆盖一切）。
 * 只写 outcome，不碰 task.state——「不计入」是这一时段的裁定，不是这件事废了（硬约束 2）。
 */
export async function ruleOutcome(input: {
  plan_slot_id: string; task_id?: string | null; date: string; state: OutcomeRow['state'];
}): Promise<OutcomeRow> {
  const row: OutcomeRow = {
    plan_slot_id: input.plan_slot_id, task_id: input.task_id ?? null, date: input.date,
    state: input.state, confidence: 1,
    evidence_json: JSON.stringify([{ signal: 'explicit_confirm', strength: 'strong', value: 1, note: '用户判定' }]),
    decided_by: 'user', updated_at: new Date().toISOString(),
  };
  await put('outcome', row);
  await bumpOutcomePrior();
  return row;
}

/** 撤销裁定：删掉 outcome 行，这条计划回到推断结果（不做「跳过」，那是硬约束 2 明确禁止的） */
export async function clearRuling(planSlotId: string): Promise<void> {
  await del('outcome', planSlotId);
}

/**
 * 个人先验 forget_rate（analytics §3.0 硬约束 4 + §10.1）：在「计划了但当天查无实录」的裁定里，
 * 用户事后确认「其实做了」的占比。总体取无记录那批，因为 forget 说的就是这一批里的偏差；
 * 只统计 decided_by='user'，把推断也算进去会让阈值自我强化、越算越不敢判没做。
 */
async function bumpOutcomePrior(): Promise<void> {
  const [rows, slots, logs] = await Promise.all([all('outcome'), all('plan_slot'), all('log_entry')]);
  const slotById = new Map(slots.map(s => [s.id, s]));
  const recorded = new Set(logs.filter(l => l.task_id).map(l => l.date + '|' + l.task_id));
  const noRecord = rows.filter(o => {
    if (o.decided_by !== 'user' || (o.state !== 'done' && o.state !== 'missed')) return false;
    const s = slotById.get(o.plan_slot_id);
    return s?.task_id ? !recorded.has(o.date + '|' + s.task_id) : true;
  });
  if (!noRecord.length) return;
  const forgotten = noRecord.filter(o => o.state === 'done').length;
  await put('outcome_prior', { key: 'forget_rate', value: round(forgotten / noRecord.length, 4) });
}

/**
 * 欠着要处理的那批：过去账本日排了又没做成、从没排过的 ready 事务、这两天到期的。
 * 已结账的日子读报告里的桶（判据算过，精确），没结账的日子只能看「那天有没有这件事的记录」——
 * 这两种在 UI 上必须分开说，把没结账的日子说成「没做」就是冤枉人（PRD §3.2 关键点 2）。
 * 行的形状与措辞判据在 core/loops（那边纯函数有用例），这里只负责从库里把它们挑出来。
 */
export type { LoopItem as OpenItem, LoopStatus } from '../core/loops';

export async function openLoops(ledger: string, limit = 20): Promise<OpenItem[]> {
  return (await loopSnapshot(ledger)).active.slice(0, limit);
}

export async function loopSnapshot(ledger: string) {
  const [slots, logs, tasks, outcomes, reports, routines, recovery] = await Promise.all([
    all('plan_slot'), all('log_entry'), all('task'), all('outcome'), all('diff_report'), all('routine'), returnState(),
  ]);
  const cats = Object.fromEntries(routines.map(r => [r.id, r.category]));
  const ruled = new Map(outcomes.map(o => [o.plan_slot_id, o]));
  const taskById = new Map(tasks.map(t => [t.id, t]));
  const logged = new Set(logs.filter(l => l.task_id).map(l => l.date + '|' + l.task_id));
  const previouslyUsed = new Set(logs.map(l => l.task_id));
  for (const o of outcomes) previouslyUsed.add(o.task_id);
  const out: OpenItem[] = [];
  // 自主日常（source='routine'）不进这一列：它本来就天天/周周回来，"挪到今晚"是句空话；
  // 它漏记的账在 对账/报告 里说（11-24 口径：没记就算没做），不在这儿占位置。
  const past = slots.filter(s => s.date < ledger && s.source !== 'routine' && !isBaselineSlot(s, cats));
  const booked = new Set(slots.filter(s => s.date >= ledger).map(s => s.task_id));
  const forwarded = new Set(slots.flatMap(s => s.shifted_from_id ? [s.shifted_from_id] : []));
  const settledBuckets = new Map<string, string>();
  const settledDays = new Set<string>();
  for (const r of reports) {
    if (!r.confirmed_at) continue;
    settledDays.add(r.date);
    for (const it of reportItems(r).items) {
      previouslyUsed.add(it.task_id);
      if (it.plan_slot_id && !r.needs_recompute) settledBuckets.set(it.plan_slot_id, it.bucket);
    }
  }
  // 普通事务后续已交付就不再催办旧排期。保留各日原判定，周期、目标和父任务各自计数。
  const parents = new Set(tasks.map(t => t.parent_id));
  const completedThrough = new Map<string, string>();
  const stateOf = (id: string) => {
    const rule = ruled.get(id)?.state;
    return rule && rule !== 'unknown' ? rule : settledBuckets.get(id);
  };
  const completed = (state?: string) => state === 'done_inferred' || !!state && DONE_ASPECT.includes(state);
  for (const s of past) {
    const t = s.task_id && taskById.get(s.task_id);
    if (!t || t.cycle || t.target || t.deadline_tracked || parents.has(t.id) || s.shifted_to_date) continue;
    if (completed(stateOf(s.id)) &&
        s.date > (completedThrough.get(t.id) ?? '')) completedThrough.set(t.id, s.date);
  }
  for (const s of past) {
    const t = s.task_id ? taskById.get(s.task_id) : null;
    if (!t || t.hold || booked.has(t.id) || t.deadline_completed_on || t.state === 'done' || t.state === 'dropped' || t.state === 'someday') continue;
    if (s.date <= (t.recovered_through ?? '') || s.date < (completedThrough.get(t.id) ?? '')) continue;
    if (s.shifted_to_date || forwarded.has(s.id)) continue;
    const state = stateOf(s.id);
    if (completed(state) || state === 'shifted' || state === 'excluded' || state === 'dropped') continue;
    const status = state === 'partial' || state === 'missed' ? state : 'unsettled';
    if (status === 'unsettled' && logged.has(s.date + '|' + s.task_id)) continue;
    // 已经结账的清单项只有明确遗漏或顺延才重新出现，未定钟点本身不会产生欠账。
    if (status === 'unsettled' && settledDays.has(s.date) && s.planned_mode !== 'timed') continue;
    // 没结账的日子只能标「没判定」：那天可能只是没记，别替人认输（PRD §4.4 桶 6）
    out.push({
      key: s.id, slot_id: s.id, task_id: s.task_id, title: t.title, date: s.date,
      min: s.minutes ?? 0, status, due_date: t.due_date, shift_count: t.shift_count,
    });
  }
  // 这段窗口之前排过的事也不算「从没排过」：否则欠了三周的那件会从这一列里消失
  const everPlanned = new Set(slots.filter(s => s.date < ledger && s.task_id).map(s => s.task_id as string));
  for (const t of tasks) {
    if (t.hold || t.managed_step || t.target || t.cycle || t.deadline_tracked || t.state !== 'ready' && t.state !== 'doing') continue;
    if (booked.has(t.id) || everPlanned.has(t.id) || previouslyUsed.has(t.id)) continue;
    const due = t.due_date && t.due_date <= addDays(ledger, 1) ? t.due_date : null;
    out.push({
      key: 'task:' + t.id, slot_id: null, task_id: t.id, title: t.title, date: null,
      min: t.estimate_min ?? 0, status: due ? (due < ledger ? 'overdue' : 'due') : 'never',
      due_date: t.due_date, shift_count: t.shift_count,
    });
  }
  const rank = { overdue: 0, due: 1, partial: 2, missed: 2, unsettled: 3, never: 4 } as const;
  out.sort((a, b) => rank[a.status] - rank[b.status]
      || (a.due_date ?? '9999-99-99').localeCompare(b.due_date ?? '9999-99-99')
      || (b.date ?? '').localeCompare(a.date ?? '')
      || a.title.localeCompare(b.title, 'zh'));
  const active = out.filter(row => !row.date || row.date > (recovery?.through ?? ''));
  return { active, loops: out, slots, logs, tasks, outcomes, reports, recovery };
}

/**
 * 打开对账页：有报告就读报告，没有就现场算一遍（不落库，结账才落）
 */
export async function previewDay(date: string, options?: { bundle: ReconcileBundle; deferRoutineMisses?: boolean }): Promise<ReconcileResult> {
  const bundle = options?.bundle ?? await loadDay(date);
  const extra = await gatherExtra(date);
  return reconcileDay({ date, slots: bundle.slots, logs: bundle.logs, tasks: bundle.tasks, outcomes: bundle.outcomes,
    routineCats: bundle.routineCats, archived: bundle.archived, deferRoutineMisses: options?.deferRoutineMisses, ...extra });
}

export function reportItems(report: DiffReportRow): { items: DiffItem[]; unplanned: DiffItem[]; metrics: DayMetrics } {
  const metrics = JSON.parse(report.metrics_json) as DayMetrics;
  // 旧版的合计把顺延也算成了没做，按原明细中「没做」一项读取。
  if (metrics?.cnt_by_bucket) metrics.missed_cnt = metrics.cnt_by_bucket.missed ?? metrics.missed_cnt;
  if (metrics?.minutes_by_bucket) metrics.missed_min = metrics.minutes_by_bucket.missed ?? metrics.missed_min;
  return {
    items: JSON.parse(report.items_json) as DiffItem[],
    unplanned: JSON.parse(report.unplanned_json) as DiffItem[],
    metrics,
  };
}

/** 待判队列：未结账时也可核对系统推断的遗漏，手动裁定优先。 */
export function pendingRulings(res: ReconcileResult, { includeInferredMisses = false } = {}): DiffItem[] {
  return res.items
    .filter(i => includeInferredMisses ? needsPlanCheck(i) : i.bucket === 'unknown')
    .sort((a, b) => b.confidence - a.confidence || b.planned_min - a.planned_min);
}

/** 期间总览：把一串日报告拉成桶矩阵，报告页与探测器共用同一份口径 */
export async function rangeReports(from: string, to: string): Promise<DiffReportRow[]> {
  if (from > to) return [];
  assertDate(from, 'from');
  assertDate(to, 'to');
  return (await getDb()).getAll('diff_report', IDBKeyRange.bound(from, to));
}

/** 报告页的「合计校验」一行（design §9）：把四条守恒式摊开，差额非 0 就标红，不静默 */
/** 一条加减 ＋ 它平不平。UI 只许按 ok 上色：曾经用「行里有没有 `= 0`」猜，
 * 于是写成「计划外合计差 0」的两行明明为 0 却涂红，和上面「都对得上」自相矛盾。 */
export interface AuditRow { text: string; ok: boolean }

export async function auditAccounts(date: string): Promise<{ ok: boolean; check: AccountCheck; rows: AuditRow[] }> {
  const bundle = await loadDay(date);
  const extra = await gatherExtra(date);
  const input: ReconcileInput = { date, slots: bundle.slots, logs: bundle.logs, tasks: bundle.tasks, outcomes: bundle.outcomes, routineCats: bundle.routineCats, ...extra };
  const res = reconcileDay(input);
  const check = verifyAccounts(res, input);
  const planActual = res.items.reduce((s, i) => s + i.actual_min, 0) + res.unplanned.reduce((s, i) => s + i.actual_min, 0);
  const baseActual = bundle.logs.filter(l => isBaselineLog(l, bundle.routineCats)).reduce((s, l) => s + logMinutes(l), 0);
  const rows: AuditRow[] = [
    // 三条相加才等于全部记录：只列计划内那一段，读者拿「实际 4h20m」一对就像算错了
    { text: '实录 ' + planActual + ' + 底图 ' + baseActual + ' − 全部记录 = ' + check.actualDelta, ok: check.actualDelta === 0 },
    { text: '计划 ' + res.items.reduce((s, i) => s + i.planned_min, 0) + ' − 非底图计划 = ' + check.plannedDelta, ok: check.plannedDelta === 0 },
    { text: '计划外合计差 ' + check.unplannedDelta, ok: check.unplannedDelta === 0 },
    { text: '不计入合计差 ' + check.excludedDelta, ok: check.excludedDelta === 0 },
  ];
  return { ok: Object.values(check).every(v => v === 0), check, rows };
}

/** 一直没完成榜（PRD §2 的 3 击路径）：按事务聚合，顺延次数 × 欠账时长排序 */
export interface StalledRow {
  task_id: string; title: string; shift_count: number; missed_min: number;
  times: number; last_date: string | null; aspect: string | null;
}

export async function stalledBoard(from: string, to: string): Promise<StalledRow[]> {
  const reports = await rangeReports(from, to);
  const acc = new Map<string, StalledRow>();
  const tasks = new Map((await all('task')).map(t => [t.id, t]));
  for (const r of reports) {
    if (!r.confirmed_at || r.needs_recompute) continue;
    for (const it of reportItems(r).items) {
      if (!it.task_id) continue;
      if (tasks.get(it.task_id)?.hold || it.bucket !== 'missed' && it.bucket !== 'partial' && it.bucket !== 'dropped') continue;
      const cur = acc.get(it.task_id) ?? {
        task_id: it.task_id, title: it.title, shift_count: 0, missed_min: 0, times: 0, last_date: null, aspect: it.aspect_top,
      };
      cur.times += 1;
      cur.missed_min += Math.max(0, it.planned_min - it.actual_min);
      if (!cur.last_date || r.date > cur.last_date) cur.last_date = r.date;
      cur.aspect = it.aspect_top ?? cur.aspect;
      acc.set(it.task_id, cur);
    }
  }
  const out = [...acc.values()];
  for (const row of out) row.shift_count = tasks.get(row.task_id)?.shift_count ?? row.shift_count;
  return out.sort((a, b) => b.shift_count - a.shift_count || b.missed_min - a.missed_min);
}
