// IndexedDB 仓储：逐表对齐 src/db/schema.sql（用户批准的「本地优先」偏差，见 docs/process-log.md）
// 不用浏览器端 SQLite 的原因：wasm 约 100-200KB，且 OPFS 同步 API 要 COOP/COEP 头，静态托管未必给，
// 首包 ≤200KB（design §7）会直接被顶穿。代价是 SQL 在这里不可用，唯一性改由 keyPath / unique index 承担，
// 所以 schema.sql 仍是规范，导出与迁移以它为准。
import { openDB, type IDBPDatabase, type IDBPTransaction } from 'idb';
import { STORES, STORE_NAMES } from './stores';
import type * as T from '../types';

export const DB_NAME = 'daydiff';
export const DB_VERSION = 3;

/** plan_slot 在 SQLite 里靠 IFNULL 兜复合唯一索引（PRD §3.3），IDB 只能把它物化成一个字段 */
export interface SlotRow extends T.PlanSlotRow { uq_key: string }

export interface Rows {
  setting: T.SettingRow;
  routine: T.RoutineRow;
  preset: T.PresetRow;
  task: T.TaskRow;
  long_constraint: T.LongConstraintRow;
  constraint_event: T.ConstraintEventRow;
  plan_slot: SlotRow;
  log_entry: T.LogEntryRow;
  outcome: T.OutcomeRow;
  outcome_prior: T.OutcomePriorRow;
  diff_report: T.DiffReportRow;
  reminder: T.ReminderRow;
  reminder_fire: T.ReminderFireRow;
  calendar_account: T.CalendarAccountRow;
  calendar_event: T.CalendarEventRow;
  aspect: T.AspectRow;
  lexicon: T.LexiconRow;
  entity: T.EntityRow;
  entity_alias: T.EntityAliasRow;
  vague_term: T.VagueTermRow;
  lexicon_conflict: T.LexiconConflictRow;
  aspect_merge: T.AspectMergeRow;
  classify: T.ClassifyRow;
  metric_bucket: T.MetricBucketRow;
  metric_aspect: T.MetricAspectRow;
  detector: T.DetectorRow;
  insight: T.InsightRow;
  budget_ledger: T.BudgetLedgerRow;
  pricing_config: T.PricingConfigRow;
  analysis_state: T.AnalysisStateRow;
}

export type StoreName = keyof Rows;
type Key = IDBValidKey;

interface Entry<V> { value: V; key: Key; indexes: Record<string, Key> }

export type DayDiffDB = {
  [N in StoreName]: Entry<Rows[N]>
};

export function slotUqKey(s: Pick<T.PlanSlotRow, 'date' | 'start_time' | 'end_time' | 'task_id'>): string {
  return [s.date, s.start_time ?? '', s.end_time ?? '', s.task_id ?? ''].join('|');
}

export function asSlot(s: T.PlanSlotRow): SlotRow {
  return { ...s, uq_key: slotUqKey(s) };
}

let dbp: Promise<IDBPDatabase<DayDiffDB>> | null = null;

export function getDb(): Promise<IDBPDatabase<DayDiffDB>> {
  if (!dbp) {
    dbp = openDB<DayDiffDB>(DB_NAME, DB_VERSION, {
      upgrade(db, oldV, _newV, tx) {
        for (const key of STORE_NAMES) {
          const name = key as StoreName;
          if (db.objectStoreNames.contains(name)) continue;
          const def = STORES[key];
          const store = db.createObjectStore(name, { keyPath: def.keyPath as string | string[] });
          for (const [idx, kp, unique] of def.indexes) {
            store.createIndex(idx, kp as string | string[], { unique: !!unique });
          }
        }
        if (oldV === 1) void restoreShiftLinks(tx).catch(() => tx.abort());
      },
    });
  }
  return dbp;
}

export async function closeDb(): Promise<void> {
  if (dbp) { const d = await dbp; d.close(); dbp = null; }
}

export async function dropDatabase(): Promise<void> {
  await closeDb();
  const req = indexedDB.deleteDatabase(DB_NAME);
  await new Promise<void>((res, rej) => { req.onsuccess = () => res(); req.onerror = () => rej(req.error); });
}

// ─── 读写原语 ───

export async function put<N extends StoreName>(name: N, value: RowOf<N>): Promise<void> {
  if (changesDay(name)) {
    const row = value as Rows[DayInputStore];
    await transact([name, 'diff_report'], 'readwrite', async tx => {
      const store = tx.objectStore(name);
      const key = 'id' in row ? row.id : row.plan_slot_id;
      const before = await store.get(key) as Rows[DayInputStore] | undefined;
      await store.put(value as never);
      await markReportsChanged(tx, row.date, before?.date);
    });
    return;
  }
  await (await getDb()).put(name, value as never);
}

/** 批量写：整批一个事务，中途抛错整批回滚——KB 装载与 demo 种子都靠这条保证「要么全有要么全无」 */
export async function bulkPut<N extends StoreName>(name: N, values: RowOf<N>[], onProgress?: (done: number) => void): Promise<void> {
  const db = await getDb();
  const tx = db.transaction(name, 'readwrite');
  const store = tx.objectStore(name);
  let i = 0;
  // 不逐条 await：2.5k 行会慢一个数量级；失败原因统一由 tx.done 抛出，单条 request 的 rejection 必须就地咽掉
  for (const v of values) { store.put(v as never).catch(() => {}); if (++i % 500 === 0) onProgress?.(i); }
  await tx.done;
  onProgress?.(i);
}

export async function get<N extends StoreName>(name: N, key: Key): Promise<RowOf<N> | undefined> {
  return (await getDb()).get(name, key as IDBValidKey) as Promise<RowOf<N> | undefined>;
}

export async function del<N extends StoreName>(name: N, key: Key): Promise<void> {
  if (changesDay(name)) {
    await transact([name, 'diff_report'], 'readwrite', async tx => {
      const store = tx.objectStore(name);
      const before = await store.get(key) as Rows[DayInputStore] | undefined;
      await store.delete(key);
      await markReportsChanged(tx, before?.date);
    });
    return;
  }
  await (await getDb()).delete(name, key as IDBValidKey);
}

/** 存储层真正的行类型：plan_slot 带 uq_key，其余与 schema.sql 逐列一致 */
export type RowOf<N extends StoreName> = DayDiffDB[N]['value'];

export async function all<N extends StoreName>(name: N): Promise<RowOf<N>[]> {
  return (await getDb()).getAll(name) as Promise<RowOf<N>[]>;
}

export async function byIndex<N extends StoreName>(name: N, index: string, query?: IDBKeyRange | Key): Promise<RowOf<N>[]> {
  return (await getDb()).getAllFromIndex(name, index as never, query as never) as Promise<RowOf<N>[]>;
}

export async function count(name: StoreName): Promise<number> {
  return (await getDb()).count(name);
}

export async function clearAll(): Promise<void> {
  const db = await getDb();
  const tx = db.transaction(STORE_NAMES as StoreName[], 'readwrite');
  for (const name of STORE_NAMES) tx.objectStore(name as StoreName).clear();
  await tx.done;
}

/** 跨表原子写：确认结账（plan_slot + outcome + diff_report + metric_*）必须一起落，否则桶账对不上。
 *  mode 走泛型而非 IDBTransactionMode 联合——否则 idb 会把写方法判成可选，编译期就写不了。 */
export async function transact<R, M extends IDBTransactionMode = 'readwrite'>(
  names: StoreName[], mode: M,
  fn: (tx: IDBPTransaction<DayDiffDB, StoreName[], M>) => Promise<R> | R,
): Promise<R> {
  const db = await getDb();
  const tx = db.transaction(names, mode);
  const done = tx.done;
  void done.catch(() => {});
  try {
    const result = await fn(tx);
    await done;
    return result;
  } catch (error) {
    try { tx.abort(); } catch { /* 请求失败时 IndexedDB 可能已经回滚。 */ }
    throw error;
  }
}

type DayInputStore = 'plan_slot' | 'log_entry' | 'outcome';
const changesDay = (name: StoreName): name is DayInputStore => name === 'plan_slot' || name === 'log_entry' || name === 'outcome';

/** 给旧版的单向顺延补上来源日期，并标记需要更新的旧对账。 */
export async function restoreShiftLinks(
  tx: IDBPTransaction<DayDiffDB, StoreName[], 'readwrite' | 'versionchange'>,
): Promise<void> {
  const slots = tx.objectStore('plan_slot');
  const [rows, reports] = await Promise.all([slots.index('by_date').getAll(), tx.objectStore('diff_report').getAll()]);
  const byId = new Map(rows.map(slot => [slot.id, slot]));
  const changed = new Set<string>();
  for (const target of rows) {
    const source = byId.get(target.shifted_from_id ?? '');
    if (!source || source.shifted_to_date || source.date >= target.date) continue;
    source.shifted_to_date = target.date;
    await slots.put(source);
    changed.add(source.date);
  }
  for (const report of reports) {
    try {
      const items = JSON.parse(report.items_json) as T.DiffItem[];
      if (items.some(item => item?.bucket === 'shifted' && item.outcome !== 'shifted')) changed.add(report.date);
    } catch {
      // 历史快照有损坏时，仍然允许打开账本并补齐排期。
    }
  }
  await markReportsChanged(tx, ...changed);
}

export async function markReportsChanged(
  tx: IDBPTransaction<DayDiffDB, StoreName[], 'readwrite' | 'versionchange'>,
  ...dates: (string | undefined)[]
): Promise<void> {
  const reports = tx.objectStore('diff_report');
  for (const date of new Set(dates)) {
    if (!date) continue;
    const report = await reports.get(date);
    if (report) {
      await reports.put({ ...report, needs_recompute: report.confirmed_at ? true : undefined,
        change_seq: (report.change_seq ?? 0) + 1 });
    }
  }
}

// ─── setting ───

export async function settingGet(key: string): Promise<string | null> {
  const row = await get('setting', key);
  return row ? row.value : null;
}

export async function weekStartsOnMonday(): Promise<boolean> {
  return await settingGet('week_starts_on_monday') !== '0';
}

export async function settingSet(key: string, value: string): Promise<void> {
  await put('setting', { key, value });
}

export async function settingsAll(): Promise<Record<string, string>> {
  const rows = await all('setting');
  const out: Record<string, string> = {};
  for (const r of rows) out[r.key] = r.value;
  return out;
}

/** 装在当前这一周的周一：单双周从这天数，不该由代码替用户指定某个历史日期 */
export function installWeekMonday(now = new Date()): string {
  const d = new Date(now);
  d.setHours(12, 0, 0, 0);                                  // 中午取日，避开时区边界把周算错一天
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));          // 周一为一周之首（与 week_starts_on_monday 默认一致）
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/** 旧版本写死的那个锚点；见到它就当成"从没改过"，一次性挪到安装当周 */
const LEGACY_ANCHOR = '2026-03-02';

export const DEFAULT_SETTINGS: Record<string, string> = {
  // 底图模板：''＝没铺过，词表只认通用层。11-24 删掉了「人群」那一维，这里不再有身份
  active_template: '',
  anchor_date: installWeekMonday(),
  day_cut_hour: '4',
  week_starts_on_monday: '1',
  plan_capacity_per_day: '360',
  // M6 提醒：阈值与设置页同源，PRD §4.6 的默认值
  remind_before_min: '10',
  remind_start_late_min: '3',
  remind_day_close_at: '21:30',
  remind_week_report_at: '20:00',
  remind_vague_days: '7',
  remind_vague_min: '3',
  remind_shift_nag: '2',
  remind_daily_cap: '8',
  theme: 'auto',
  kb_version: '0',
};

export async function ensureSettings(): Promise<void> {
  const have = await settingsAll();
  const writes: Rows['setting'][] = [];
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) if (have[k] === undefined) writes.push({ key: k, value: v });
  if (writes.length) await bulkPut('setting', writes);
  // 老库迁移：只搬那个写死的默认值，用户自己挑过的日期一律不动
  if (have['anchor_date'] === LEGACY_ANCHOR) await settingSet('anchor_date', installWeekMonday());
}
