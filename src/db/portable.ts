// 备份与恢复：本地优先的代价是「数据只在这台浏览器的 IndexedDB 里」，所以整体搬走不是加分项，是底线（PRD §2 短板表）。
// 口径：一个 JSON 装满全部 store，恢复走单个事务——中途 ConstraintError 就整批回滚，不会出现「routine 换了 plan_slot 没换」。
// CSV/Markdown 报表导出属于 P1（PRD §7），首包路径上不背。
import { validOptions } from '../core/management';
import { STORES, STORE_NAMES } from './stores';
import { all, get, restoreShiftLinks, settingGet, transact, type DayDiffDB, type StoreName } from './db';
import type { IDBPTransaction } from 'idb';
import { addDays, dayKeyFor, isValidDate, parseHM, rangeDates } from '../core/date';
import { buildIcs, type FeedEvent } from '../core/ics';
import { expandRange } from '../core/routine';
import { ALL_BUCKETS, type DayMetrics } from '../core/reconcile';

import type { ConstraintEventRow, DiffReportRow, LongConstraintRow } from '../types';
import { constraintRange } from './constraint';
import { reportItems } from './diff';

/**
 * CSV 出口（feature-gap B1）：时间记录类数据最容易把自己锁死在 App 里，
 * 一份能在 Excel 里打开的原始表，是「数据是你的」这句话的凭据。
 * 各表用空行分隔，日期一律 ISO。
 */
export async function buildCsv(from: string, to: string): Promise<string> {
  const [logs, slots, tasks, reports, constraints] = await Promise.all([
    all('log_entry'), all('plan_slot'), all('task'), all('diff_report'), constraintRange(from, to),
  ]);
  const taskById = new Map(tasks.map(t => [t.id, t]));
  const q = (v: unknown): string => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  const line = (xs: unknown[]): string => xs.map(q).join(',');
  const out: string[] = [];

  out.push('# log_entry');
  out.push(line(['date', 'start_time', 'end_time', 'minutes', 'task', 'kind', 'source', 'note']));
  logs.filter(l => l.date >= from && l.date <= to)
    .sort((a, b) => a.date.localeCompare(b.date) || (a.start_time ?? '').localeCompare(b.start_time ?? ''))
    .forEach(l => out.push(line([l.date, l.start_time, l.end_time, l.minutes, taskById.get(l.task_id ?? '')?.title ?? '', l.kind, l.source, l.note])));

  out.push('', '# plan_slot');
  out.push(line(['date', 'start_time', 'end_time', 'minutes', 'task', 'planned_mode', 'source', 'shift_count']));
  slots.filter(s => s.date >= from && s.date <= to)
    .sort((a, b) => a.date.localeCompare(b.date) || (a.start_time ?? '99').localeCompare(b.start_time ?? '99'))
    .forEach(s => {
      const task = taskById.get(s.task_id ?? '');
      out.push(line([s.date, s.start_time, s.end_time, s.minutes, task?.title, s.planned_mode, s.source, task?.shift_count]));
    });

  out.push('', '# diff_report');
  out.push(line(['date', 'planned_min', 'actual_min', 'done_min', 'unknown_min', 'unplanned_min', 'confirmed_at']));
  reports.filter(r => r.date >= from && r.date <= to)
    .sort((a, b) => a.date.localeCompare(b.date))
    .forEach(r => {
      let m: Record<string, number> = {};
      try { m = JSON.parse(r.metrics_json) as Record<string, number>; } catch { m = {}; }
      out.push(line([r.date, r.planned_min, r.actual_min, m.done_min ?? '', r.unknown_min, m.unplanned_min ?? '', r.confirmed_at ?? '']));
    });
  if (constraints.rules.length) {
    out.push('', '# long_constraint', line(['id', 'title', 'start_date', 'end_date']));
    for (const rule of constraints.rules) out.push(line([rule.id, rule.title, rule.start_date, rule.end_date]));
  }
  if (constraints.events.length) {
    out.push('', '# constraint_event', line(['date', 'occurred_at', 'constraint_id', 'title']));
    const titles = new Map(constraints.rules.map(rule => [rule.id, rule.title]));
    for (const event of constraints.events.sort((a, b) => a.date.localeCompare(b.date) || a.occurred_at.localeCompare(b.occurred_at))) {
      out.push(line([event.date, event.occurred_at, event.constraint_id, titles.get(event.constraint_id)]));
    }
  }
  return out.join('\r\n') + '\r\n';
}

export const SNAPSHOT_APP = 'DayDiff';
export const SNAPSHOT_VERSION = 2;

export interface Snapshot {
  app: string;
  version: number;
  exported_at: string;
  kb_version: string;
  counts: Record<string, number>;
  rows: Record<string, unknown[]>;
}

function knownStores(): StoreName[] {
  return STORE_NAMES as StoreName[];
}

const RECOVERY_KEY = 'backup_before_restore';
const isPrivateSetting = (row: unknown): boolean =>
  typeof row === 'object' && row != null && 'key' in row &&
  (row.key === 'llm_key' || row.key === 'llm_budget_reservations' || row.key === RECOVERY_KEY);

async function snapshotIn(tx: IDBPTransaction<DayDiffDB, StoreName[], 'readonly' | 'readwrite'>): Promise<Snapshot> {
  const rows: Record<string, unknown[]> = {};
  const counts: Record<string, number> = {};
  for (const n of knownStores()) {
    const list = (await tx.objectStore(n).getAll()) as unknown[];
    rows[n] = n === 'setting' ? list.filter(row => !isPrivateSetting(row)) : list;
    counts[n] = rows[n].length;
  }
  const settings = (rows.setting ?? []) as { key: string; value: string }[];
  return {
    app: SNAPSHOT_APP,
    version: SNAPSHOT_VERSION,
    exported_at: new Date().toISOString(),
    kb_version: settings.find(s => s.key === 'kb_version')?.value ?? '0',
    counts,
    rows,
  };
}

export const buildSnapshot = (): Promise<Snapshot> => transact(knownStores(), 'readonly', snapshotIn);

export function snapshotJson(s: Snapshot): string {
  return JSON.stringify(s);
}

const REQUIRED_REPORT_METRICS = [
  'planned_min', 'planned_work_min', 'actual_min', 'done_min', 'missed_min', 'baseline_min',
  'unknown_min', 'excluded_min', 'excluded_cnt', 'unplanned_min', 'planned_cnt', 'done_cnt',
  'missed_cnt', 'unknown_cnt', 'shift_cnt',
] as const satisfies readonly (keyof DayMetrics)[];

const clock = (value: unknown): boolean => typeof value === 'string' && /^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(value);
const dateOrEmpty = (value: unknown): boolean => value == null || typeof value === 'string' && isValidDate(value);
const date = (value: unknown): value is string => typeof value === 'string' && isValidDate(value);
const instant = (value: unknown): boolean => typeof value === 'string' &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;

function validateLedgerRows(name: StoreName, rows: readonly unknown[]) {
  if (name === 'diff_report') { validateReportRows(rows); return; }
  for (const value of rows) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('备份里的 ' + name + ' 记录有损坏。请换一份原始备份。');
    const row = value as Record<string, unknown>;
    const title = typeof row.title === 'string' && !!row.title.trim();
    let valid = true;
    if (name === 'routine') valid = title && clock(row.start_time) && clock(row.end_time) &&
      Array.isArray(row.weekdays) && row.weekdays.every(day => Number.isInteger(day) && day >= 1 && day <= 7) &&
      typeof row.category === 'string' && ['all', 'odd', 'even'].includes(String(row.week_parity)) &&
      dateOrEmpty(row.start_date) && dateOrEmpty(row.end_date) &&
      Array.isArray(row.cancel_dates) && row.cancel_dates.every(day => typeof day === 'string' && isValidDate(day));
    if (name === 'task') valid = validOptions(row as unknown as import('../types').TaskRow) && typeof row.title === 'string' && typeof row.state === 'string' &&
      typeof row.created_at === 'string' && typeof row.updated_at === 'string' && Number.isFinite(row.shift_count) &&
      dateOrEmpty(row.due_date) && dateOrEmpty(row.deadline_completed_on) && dateOrEmpty(row.deadline_completed_ledger) &&
      dateOrEmpty(row.recovered_done_on) && dateOrEmpty(row.recovered_through);
    if (name === 'plan_slot' || name === 'log_entry') valid = typeof row.date === 'string' && isValidDate(row.date) &&
      (row.start_time == null || clock(row.start_time)) && (row.end_time == null || clock(row.end_time)) &&
      (name === 'plan_slot' ? row.minutes == null || Number.isFinite(row.minutes) : Number.isFinite(row.minutes));
    if (name === 'setting') valid = typeof row.value === 'string';
    if (name === 'long_constraint') valid = title && date(row.start_date) && instant(row.started_at) &&
      (row.end_date === null && row.ended_at === null ||
        date(row.end_date) && row.end_date >= row.start_date && instant(row.ended_at));
    if (name === 'constraint_event') valid = typeof row.constraint_id === 'string' && date(row.date) && instant(row.occurred_at);
    if (!valid) throw new Error('备份里的 ' + name + ' 记录有损坏。请换一份原始备份。');
  }
}

function validateConstraintLinks(rows: Snapshot['rows']) {
  const ids = new Set(((rows.long_constraint ?? []) as LongConstraintRow[]).map(rule => rule.id));
  if (((rows.constraint_event ?? []) as ConstraintEventRow[]).some(event => !ids.has(event.constraint_id))) {
    throw new Error('备份里有找不到所属约束的记录。请换一份原始备份。');
  }
}

function validateReportRows(rows: readonly unknown[]): void {
  for (const entry of rows) {
    const row = entry as DiffReportRow;
    try {
      if (!row || !isValidDate(row.date) ||
        [row.items_json, row.unplanned_json, row.metrics_json].some(value => typeof value !== 'string')) throw new Error();
      const { items, unplanned, metrics } = reportItems(row);
      if (!Array.isArray(items) || !Array.isArray(unplanned) || !metrics ||
        REQUIRED_REPORT_METRICS.some(key => !Number.isFinite(metrics[key]))) throw new Error();
      for (const item of [...items, ...unplanned]) {
        if (!item || typeof item.title !== 'string' || !ALL_BUCKETS.includes(item.bucket) ||
          !Number.isFinite(item.planned_min) || !Number.isFinite(item.actual_min) ||
          !Array.isArray(item.log_ids) || !item.log_ids.every(id => typeof id === 'string') ||
          !Array.isArray(item.evidence) || !item.evidence.every(evidence => evidence && typeof evidence.note === 'string')) {
          throw new Error();
        }
      }
    } catch {
      const date = isValidDate(row?.date) ? '（' + row.date + '）' : '';
      throw new Error('备份里的对账明细' + date + '有损坏。请换一份原始备份。');
    }
  }
}

/** 解析并校验；失败抛「发生了什么 + 下一步」，UI 直接把 message 当文案显示（design §8.4） */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('备份文件不是合法 JSON，可能在传输中被截断。下一步：重新导出一次，或换用未压缩的原文件。');
  }
  const s = raw as Partial<Snapshot>;
  if (!s || typeof s !== 'object' || !s.rows || typeof s.rows !== 'object' || Array.isArray(s.rows)) {
    throw new Error('这不是 DayDiff 的备份文件（里面没有 rows）。下一步：用设置页「导出备份」生成的 .json。');
  }
  if (s.app !== SNAPSHOT_APP) {
    throw new Error('备份来自别的应用（app=' + String(s.app) + '）。本应用只认自己导出的文件。');
  }
  if (s.version != null && (!Number.isInteger(s.version) || s.version < 1)) {
    throw new Error('备份版本格式无效，请换一份原始备份。');
  }
  if ((s.version ?? 0) > SNAPSHOT_VERSION) {
    throw new Error('备份版本 v' + s.version + ' 比当前程序 v' + SNAPSHOT_VERSION + ' 新。下一步：先更新应用再导入，否则新表的数据会被丢掉。');
  }
  for (const name of knownStores()) {
    if (!Object.hasOwn(s.rows, name)) continue;
    const rows = s.rows[name];
    const keys = [STORES[name].keyPath].flat();
    if (!Array.isArray(rows)) {
      throw new Error('备份里的 ' + name + ' 记录有损坏。请换一份原始备份。');
    }
    const seen = new Set<string>();
    for (const row of rows) {
      const values = row && typeof row === 'object' ? keys.map(key => (row as Record<string, unknown>)[key]) : [];
      if (!values.length || values.some(value => typeof value !== 'string')) {
        throw new Error('备份里的 ' + name + ' 记录有损坏。请换一份原始备份。');
      }
      const id = JSON.stringify(values);
      if (seen.has(id)) throw new Error('备份里的 ' + name + ' 有重复记录。请换一份原始备份。');
      seen.add(id);
    }
    validateLedgerRows(name, rows);
  }
  validateConstraintLinks(s.rows);
  if (!knownStores().some(name => Object.hasOwn(s.rows!, name))) throw new Error('备份中没有可恢复的数据表。');
  const counts = Object.fromEntries(knownStores().map(name => [name, (s.rows![name] ?? []).length]));
  const exported_at = typeof s.exported_at === 'string' && Number.isFinite(Date.parse(s.exported_at)) ? s.exported_at : '';
  return { ...s, app: SNAPSHOT_APP, version: s.version ?? 1, exported_at, counts, rows: s.rows } as Snapshot;
}

export interface RestoreResult { total: number; stores: Record<string, number>; skipped: string[] }

/** 整库覆盖：清空 + 写入在同一事务内完成，中途报错就整批回滚（调用方负责事先确认——这是破坏性操作） */
export async function restoreSnapshot(s: Snapshot, localKey?: string, retainCurrent = false): Promise<RestoreResult> {
  const names = knownStores();
  for (const n of Object.keys(s.rows)) {
    if ((names as string[]).includes(n) && !Array.isArray(s.rows[n])) {
      throw new Error('备份里的 ' + n + ' 不是数组，文件已损坏。下一步：换一份重新导出。');
    }
  }
  for (const name of names) validateLedgerRows(name, s.rows[name] ?? []);
  validateConstraintLinks(s.rows);
  const wanted = Object.keys(s.rows).filter(k => (names as string[]).includes(k)) as StoreName[];
  const skipped = Object.keys(s.rows).filter(k => !(names as string[]).includes(k));
  const stores: Record<string, number> = {};
  let total = 0;
  await transact(names, 'readwrite', async (tx) => {
    const previous = retainCurrent ? snapshotJson(await snapshotIn(tx)) : null;
    // 写入前按实际恢复路径校验，避免留下无法读取的恢复点。
    if (previous) parseSnapshot(previous);
    for (const n of names) { tx.objectStore(n).clear().catch(() => {}); stores[n] = 0; }
    for (const n of wanted) {
      const store = tx.objectStore(n);
      for (const row of s.rows[n]) {
        if (n === 'setting' && isPrivateSetting(row)) continue;
        // 事务内不逐条 await：失败原因由 tx.done 统一抛出，单条 request 的 AbortError 不能被当成未处理拒绝
        store.add(row as never).catch(() => {});
        total += 1; stores[n] += 1;
      }
    }
    await restoreShiftLinks(tx);
    if (localKey) await tx.objectStore('setting').put({ key: 'llm_key', value: localKey });
    if (previous) await tx.objectStore('setting').put({ key: RECOVERY_KEY, value: previous });
  });
  return { total, stores, skipped };
}

export async function readRecoverySnapshot(): Promise<Snapshot | null> {
  const row = await get('setting', RECOVERY_KEY);
  return row ? parseSnapshot(row.value) : null;
}

/**
 * 按日期导出实际日程实例，保留停开、改期、周期和临时调整。
 * 日历只包含这次选中的日期，提醒提前量与应用设置相同。
 */
export async function buildFeedIcs(days = 30, now = new Date()): Promise<string> {
  const cut = Number(await settingGet('day_cut_hour') ?? '4') || 0;
  const alarm = Number(await settingGet('remind_before_min') ?? '10');
  const from = dayKeyFor(now, cut);
  const to = addDays(from, days - 1);
  const [routines, slots, tasks, anchor, weekStart] = await Promise.all([
    all('routine'), all('plan_slot'), all('task'), settingGet('anchor_date'), settingGet('week_starts_on_monday'),
  ]);
  const byId = new Map(tasks.map(t => [t.id, t]));
  const events: FeedEvent[] = [];

  const instances = expandRange(routines, rangeDates(from, to), {
    anchor_date: anchor || from, week_starts_on_monday: weekStart === '0' ? 0 : 1,
  });
  for (const day of instances.values()) {
    for (const r of day) {
      events.push({
        uid: 'daydiff-r-' + r.routine_id + '-' + (r.moved_from ?? r.date), title: r.title, date: r.date,
        start_time: r.start_time, end_time: r.end_time, location: r.location, alarm_min: alarm,
      });
    }
  }

  const moved = new Set(slots.map(slot => slot.shifted_from_id));
  for (const s of slots) {
    if (s.source === 'routine') continue;
    if (s.shifted_to_date || moved.has(s.id)) continue;
    if (!s.start_time || !s.end_time) continue;                        // 只钉钟点的没区间，导出去会变成全天事件，不如不导
    if (s.date < from || s.date > to) continue;
    const task = s.task_id ? byId.get(s.task_id) : null;
    if (task?.deadline_completed_on && s.date >= (task.deadline_completed_ledger ?? task.deadline_completed_on)) continue;
    events.push({
      uid: 'daydiff-p-' + s.id, title: '[计划] ' + (task?.title ?? '没绑事务的时段'),
      date: parseHM(s.start_time) < cut * 60 ? addDays(s.date, 1) : s.date,
      start_time: s.start_time, end_time: s.end_time,
      alarm_min: alarm,
      note: 'DayDiff 排的计划，实际做了多久在 App 里对账',
    });
  }
  return buildIcs(events, { name: 'DayDiff ' + from.slice(5) + '–' + to.slice(5), now });
}

export function backupFilename(dateKey: string): string {
  return 'daydiff-backup-' + dateKey + '.json';
}
