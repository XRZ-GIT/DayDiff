/** 行类型与 docs/schema.sql 逐列对齐（PRD §3.3 + analytics §7 + kb/README §7 两处修订）。 */

export type IsoDate = string; // YYYY-MM-DD
export type Hm = string; // HH:MM
export type Parity = 'all' | 'odd' | 'even';
export type RoutineCategory =
  | 'class' | 'shift' | 'meeting' | 'habit' | 'commute' | 'family' | 'work' | 'other';
export type TaskState = 'vague' | 'ready' | 'doing' | 'done' | 'dropped' | 'someday';
/**
 * 排期的三种强度（PRD §4.7 的 11-24 口径）：
 * timed＝几点到几点（课表、约好的面谈）；anchor＝只知几点开始，如「下午两点开会」——
 * 会开多久当时不知道，散了再记；list＝连钟点都没有（明天要开会）。
 */
export type PlannedMode = 'timed' | 'anchor' | 'list';
export type LogKind = 'work' | 'class' | 'life' | 'break' | 'sleep';
export type OutcomeState = 'done' | 'done_inferred' | 'partial' | 'missed' | 'shifted' | 'unknown' | 'dropped' | 'excluded';
export type Scope = 'day' | 'week' | 'month' | 'year';

export interface SettingRow { key: string; value: string }

export interface RoutineRow {
  id: string;
  title: string;
  category: RoutineCategory;
  location: string | null;
  weekdays: number[];
  week_parity: Parity;
  rrule: string | null;
  start_time: Hm;
  end_time: Hm;
  start_date: IsoDate | null;
  end_date: IsoDate | null;
  cancel_dates: IsoDate[];
  move_dates: Record<IsoDate, IsoDate>;
  overrides: Record<IsoDate, Partial<Pick<RoutineRow, 'start_time' | 'end_time' | 'location' | 'title'>>>;
  color: string | null;
  locked: 0 | 1;
  preset_id: string | null;
  source: 'manual' | 'preset' | 'caldav' | 'google' | 'ics' | 'timetable_json';
  external_id: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface PresetRow { id: string; name: string; params_json: string; applied_at: string | null }

export type HoldKind = 'later' | 'waiting' | 'paused';
export interface TaskProgress {
  date: IsoDate;
  at: string;
  note: string;
  amount?: number;
  reason?: string;
  slot?: string;
}
export interface TaskTarget { total: number; unit: string }
export interface TaskCycle {
  type: 'week' | 'month' | 'interval' | 'calendar';
  value: number;
  start: IsoDate;
}
export interface TaskRow {
  hold?: { kind: HoldKind; follow?: IsoDate };
  progress?: TaskProgress[];
  target?: TaskTarget;
  cycle?: TaskCycle;
  alerts?: number[];
  managed_step?: boolean;
  finished_book?: IsoDate;
  id: string;
  title: string;
  notes: string | null;
  state: TaskState;
  concreteness: number;
  deliverable: string | null;
  first_step: string | null;
  estimate_min: number | null;
  due_date: IsoDate | null;
  deadline_tracked?: boolean;
  deadline_completed_on?: IsoDate;
  /** 只有墙上日期和账本日不同才记录，旧数据沿用完成日期。 */
  deadline_completed_ledger?: IsoDate;
  /** 整理旧事项时只记录用户确认的日期，null 表示记不清。 */
  recovered_done_on?: IsoDate | null;
  recovered_through?: IsoDate;
  routine_id: string | null;
  parent_id: string | null;
  origin: 'manual' | 'voice' | 'ai_split' | 'calendar';
  shift_count: number;
  aspect: string | null;
  verb_class: string | null;
  text_fp: string | null;
  entity: string | null;
  created_at: string;
  updated_at: string;
}

export type PlanPriority = 'must' | 'important' | 'normal';

export interface LongConstraintRow {
  id: string;
  title: string;
  start_date: IsoDate;
  started_at: string;
  end_date: IsoDate | null;
  ended_at: string | null;
}

export interface ConstraintEventRow {
  id: string;
  constraint_id: string;
  date: IsoDate;
  occurred_at: string;
}

export interface PlanSlotRow {
  id: string;
  priority?: PlanPriority;
  remind_at?: Hm;
  /** 区分同一排期的不同通知设置，旧记录留空。 */
  reminder_revision?: string;
  /** 顺延生成的格子保留来源，供欠账列表识别仍需处理的那一格。 */
  shifted_from_id?: string;
  /** 原排期保留作对账凭据，只有明确撤销顺延才重新激活。 */
  shifted_to_date?: IsoDate;
  /** 结账后续排保留原日的实际结果。 */
  shifted_after_close?: true;
  date: IsoDate;
  task_id: string | null;
  /** 由哪条日常展开出来的（source='routine' 时才有）：底图还是自主日常，靠它查 category */
  routine_id: string | null;
  start_time: Hm | null;
  end_time: Hm | null;
  planned_mode: PlannedMode;
  due_hint: string | null;
  minutes: number | null;
  source: 'manual' | 'ai_fill' | 'routine' | 'calendar';
  confirmed: 0 | 1;
  created_at: string;
  updated_at: string;
}

export interface LogEntryRow {
  id: string;
  date: IsoDate;
  task_id: string | null;
  routine_id: string | null;
  start_time: Hm | null;
  end_time: Hm | null;
  minutes: number;
  kind: LogKind;
  note: string | null;
  source: 'manual' | 'timer' | 'voice' | 'calendar' | 'import';
  confidence: number;
  late_entry: 0 | 1;
  created_at: string;
  updated_at: string;
}

export interface OutcomeRow {
  plan_slot_id: string;
  task_id: string | null;
  date: IsoDate;
  state: OutcomeState;
  confidence: number;
  evidence_json: string;
  decided_by: 'signal' | 'user';
  updated_at: string;
}

export interface EvidenceItem { signal: string; strength: 'strong' | 'medium' | 'weak'; value: number; note: string }

export type Bucket =
  /** 7 个占桶（PRD §4.4） */
  | 'done' | 'overrun' | 'early' | 'partial' | 'shifted' | 'missed' | 'unknown' | 'unplanned'
  /** 两条不占桶的状态：计划层的「这次不算」与任务层的「主动放弃」，只改分母/榜单，不进结算条 */
  | 'excluded' | 'dropped';

export interface DiffItem {
  shifted_to?: IsoDate;
  /** 计划外条目没有计划块，这里为 null */
  plan_slot_id: string | null;
  task_id: string | null;
  title: string;
  bucket: Bucket;
  planned_min: number;
  actual_min: number;
  delta_min: number;
  confidence: number;
  outcome: OutcomeState;
  evidence: EvidenceItem[];
  reason: string;
  /** 用户没填预估 → ×1.3/×0.7 没有基准，超时与提前收工两桶不可判（design §3.4） */
  est_missing?: boolean;
  /** 匹配走的第几步（PRD §4.4 表）；null=没匹配上，非占桶项 */
  match_step: 0 | 1 | 2 | 3 | null;
  /** 归入该条的实录 id：计划外条目只有这一份，展开证据时要能看到具体时段 */
  log_ids: string[];
  /** aspect 顶层，S1 切片与 work/非 work 判定都用它 */
  aspect_top: string | null;
  /** 是否进「完成率」：生活/健康/社交类与 kind=life/break 的实录不算工作（PRD §4.3、§4.4） */
  work: boolean;
}

export interface DiffReportRow {
  date: IsoDate;
  planned_min: number;
  excluded_min: number;
  unknown_min: number;
  actual_min: number;
  items_json: string;
  unplanned_json: string;
  metrics_json: string;
  narrative: string | null;
  confirmed_at: string | null;
  rollover_checked?: true;
  archived_review?: true;
  needs_recompute?: true;
  change_seq?: number;
  snapshot_fp?: string;
  version: number;
  created_at: string;
}

export interface ReminderRow {
  id: string;
  kind: 'before_routine' | 'plan_start' | 'overdue_shift' | 'day_close' | 'vague_pile' | 'week_report' | 'insight';
  lead_min: number | null;
  rule_json: string;
  channel: 'inbox' | 'push' | 'both';
  enabled: 0 | 1;
}

export interface ReminderFireRow { rule_id: string; fire_date: IsoDate; fired_at: string | null; ack: 0 | 1 }

export interface AspectRow { id: string; parent_id: string | null; label: string; preset_id: string | null; sort: number }

export interface LexiconRow {
  norm_term: string; display: string; aspect: string | null; verb_class: string | null;
  entity: string | null; src: 'preset' | 'manual' | 'model' | 'imported' | 'cooccur';
  hits: number; confirmed: 0 | 1; updated_at: string;
}

export interface EntityRow { id: string; name: string; aspect: string | null; preset_id: string | null; created_at: string }

/** 主键 (alias_norm, preset_id)：同一个别名被几层各写过，不该被全局合并成一条（kb/README §7 缺口 2）。 */
export interface EntityAliasRow { alias_norm: string; preset_id: string; entity_id: string; src: string }

export interface VagueTermRow {
  norm_term: string; missing: string | null; candidates: string | null;
  concreteness_max: number; probe: string | null; updated_at: string;
}

export interface LexiconConflictRow { norm_term: string; a: string; b: string; seen_cnt: number; resolved: 0 | 1 }

export interface ClassifyRow {
  text_fp: string; raw_sample: string; aspect: string | null; verb_class: string | null;
  entity: string | null; is_vague: 0 | 1; confidence: number | null;
  src: 'dict' | 'rule' | 'model' | 'manual'; tokens_in: number; tokens_out: number;
  batch_id: string | null; created_at: string;
}

export interface MetricBucketRow {
  scope: Scope; bucket_start: IsoDate;
  planned_min: number; done_min: number; missed_min: number; baseline_min: number;
  unknown_min: number; excluded_min: number; excluded_cnt: number; unplanned_min: number;
  adherence: number | null; ratio_median: number | null;
  planned_cnt: number; done_cnt: number; missed_cnt: number; unknown_cnt: number;
  /** 件数口径（work、扣掉不计入）：完成度与闸门 0 都按这三列汇总，不按分钟（11-26 口径） */
  item_planned_cnt: number; item_done_cnt: number;
  item_own_cnt: number; item_settled_cnt: number;
  shift_max: number; log_cnt: number; record_trust: number | null; coverage: number | null;
  completion_evidence?: boolean;
  kb_version: number | null; fp_l0: string; computed_at: string;
}

export interface MetricAspectRow {
  scope: Scope; bucket_start: IsoDate; aspect: string;
  planned_min: number; done_min: number; missed_min: number; adherence: number | null;
  /** 这一类排了几件 / 做成几件：S1 与类目条按件比（11-26 口径） */
  planned_cnt: number; done_cnt: number;
  n: number; unclassified_min: number; fp_l0: string;
}

export interface DetectorRow {
  id: string; enabled: 0 | 1; params_json: string; version: number; silenced_until: IsoDate | null;
}

export interface InsightRow {
  id: string; rule_id: string; scope: Scope; window_start: IsoDate; window_end: IsoDate;
  fp_l1: string; fp_l2: string | null; verdict: string; severity: 'info' | 'good' | 'warn';
  metrics_json: string; evidence_json: string; headline: string; action_id: string;
  narrative: string | null; narrative_src: 'template' | 'model';
  model_id: string | null; prompt_version: number | null;
  tokens_in: number; tokens_out: number; created_at: string; delivered_at: string | null; ack: string | null;
}

export interface BudgetLedgerRow {
  ym: string; kind: 'classify' | 'narrate' | 'vision'; calls: number;
  tokens_in: number; tokens_out: number; cached_in: number; cost_yuan: number; charged_at: string;
}

export interface AnalysisStateRow { scope: Scope; analyzed_through: IsoDate | null; last_fp: string | null; updated_at: string }

/** 底图展开出来的一个实例（不落库，按日现算）。 */
export interface RoutineInstance {
  routine_id: string;
  date: IsoDate;
  title: string;
  category: RoutineCategory;
  location: string | null;
  start_time: Hm;
  end_time: Hm;
  color: string | null;
  locked: 0 | 1;
  moved_from: IsoDate | null;
  overridden: boolean;
  pattern_label: string;
}

export interface RoutineContext {
  anchor_date: IsoDate;
  week_starts_on_monday: 0 | 1;
  /** 只在周期计数上起作用，不参与「是否命中」的判据 */
  week_parity_base?: number;
}

export interface CalendarAccountRow {
  id: string; provider: 'ics' | 'caldav' | 'google'; display_name: string | null;
  synced_at: string | null; enabled: 0 | 1; secret_ref: string | null;
}

export interface CalendarEventRow {
  id: string; account_id: string; external_id: string; title: string | null;
  start_dt: string | null; end_dt: string | null; location: string | null; raw_json: string | null;
  matched_routine_id: string | null; conflict: 0 | 1;
}

export interface OutcomePriorRow { key: string; value: number }
export interface PricingConfigRow { key: string; value: number; updated_at: string }
export interface AspectMergeRow { from_id: string; to_id: string; merged_at: string }
export interface KbVersionRow { key: 'kb_version'; value: string }

/** 底图模板带入的一批日常（PRD §3.3 preset 只存参数，routine 才是承载体）。 */
export interface PresetParams {
  anchor_date?: IsoDate;
  weeks?: number;
  template?: string | null;
  kb_version?: number;
}
