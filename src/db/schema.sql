-- DayDiff 规范 schema（SQLite 口径）
-- 来源：docs/PRD.md §3.3 + docs/analytics.md §3.0/§7。本文件是「规范」，运行时落在 IndexedDB（见 src/db/db.ts）。
-- 与文档的两处**已批准偏差**：
--   1) entity_alias 主键 = (alias_norm, preset_id)　——docs/kb/README.md §7 缺口2；analytics.md §7 第 448 行待同步
--   2) vague_term 表在此正式建出来　　　　　　　　——analytics.md §7 缺该表，build.mjs 曾自带最小定义
-- 另：task 的 aspect/verb_class/text_fp 三列在 analytics.md 用 ALTER TABLE 追加，此处直接写进建表语句。

PRAGMA foreign_keys = ON;

CREATE TABLE setting (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE routine (
  id TEXT PRIMARY KEY, title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'habit', location TEXT,
  weekdays TEXT NOT NULL, week_parity TEXT NOT NULL DEFAULT 'all', rrule TEXT,
  start_time TEXT NOT NULL, end_time TEXT NOT NULL,
  start_date TEXT, end_date TEXT,
  cancel_dates TEXT NOT NULL DEFAULT '[]', move_dates TEXT NOT NULL DEFAULT '{}',
  overrides TEXT NOT NULL DEFAULT '{}',
  color TEXT, locked INTEGER NOT NULL DEFAULT 1, preset_id TEXT,
  source TEXT NOT NULL DEFAULT 'manual', external_id TEXT,
  archived_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);

CREATE TABLE preset (
  id TEXT PRIMARY KEY, name TEXT NOT NULL,
  params_json TEXT NOT NULL DEFAULT '{}', applied_at TEXT
);

CREATE TABLE task (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, notes TEXT,
  state TEXT NOT NULL DEFAULT 'vague',              -- vague|ready|doing|done|dropped|someday
  concreteness INTEGER NOT NULL DEFAULT 0,
  deliverable TEXT, first_step TEXT, estimate_min INTEGER, due_date TEXT,
  deadline_tracked INTEGER, deadline_completed_on TEXT, deadline_completed_ledger TEXT,
  routine_id TEXT, parent_id TEXT,
  origin TEXT NOT NULL DEFAULT 'manual', shift_count INTEGER NOT NULL DEFAULT 0,
  aspect TEXT, verb_class TEXT, text_fp TEXT,
  entity TEXT,                                      -- 归一后的事务名，S2/S3 靠它收敛「同一件事排了 3 次」
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX idx_task_state ON task(state, due_date);
CREATE INDEX idx_task_aspect ON task(aspect, state);

CREATE TABLE long_constraint (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, start_date TEXT NOT NULL,
  started_at TEXT NOT NULL, end_date TEXT, ended_at TEXT
);
CREATE TABLE constraint_event (
  id TEXT PRIMARY KEY, constraint_id TEXT NOT NULL REFERENCES long_constraint(id),
  date TEXT NOT NULL, occurred_at TEXT NOT NULL
);
CREATE INDEX idx_constraint_event_date ON constraint_event(date);
CREATE INDEX idx_constraint_event_time ON constraint_event(constraint_id, occurred_at);

CREATE TABLE plan_slot (
  id TEXT PRIMARY KEY, date TEXT NOT NULL, task_id TEXT, routine_id TEXT,
  start_time TEXT, end_time TEXT,
  planned_mode TEXT NOT NULL DEFAULT 'timed', due_hint TEXT, minutes INTEGER,
  source TEXT NOT NULL DEFAULT 'manual', confirmed INTEGER NOT NULL DEFAULT 1,
  shifted_from_id TEXT, shifted_to_date TEXT, shifted_after_close INTEGER,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
-- NULL 在 SQLite 唯一索引里互不相等，必须 IFNULL 兜住，否则 list 模式去重失效
CREATE UNIQUE INDEX uq_plan_slot ON plan_slot(date, IFNULL(start_time,''), IFNULL(end_time,''), IFNULL(task_id,''));

CREATE TABLE log_entry (
  id TEXT PRIMARY KEY, date TEXT NOT NULL, task_id TEXT, routine_id TEXT,
  start_time TEXT, end_time TEXT, minutes INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'work', note TEXT,
  source TEXT NOT NULL DEFAULT 'manual', confidence REAL NOT NULL DEFAULT 1.0,
  late_entry INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX idx_log_date ON log_entry(date);

-- 结局态（analytics §3.0）：partial 保留实际投入，正常顺延和 excluded 不计入完成度
CREATE TABLE outcome (
  plan_slot_id TEXT PRIMARY KEY, task_id TEXT, date TEXT NOT NULL,
  state TEXT NOT NULL, confidence REAL NOT NULL,
  evidence_json TEXT NOT NULL, decided_by TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX idx_outcome_date ON outcome(date, state);
CREATE TABLE outcome_prior (key TEXT PRIMARY KEY, value REAL NOT NULL);

CREATE TABLE diff_report (
  date TEXT PRIMARY KEY,
  planned_min INTEGER NOT NULL, excluded_min INTEGER NOT NULL DEFAULT 0,
  unknown_min INTEGER NOT NULL DEFAULT 0, actual_min INTEGER NOT NULL,
  items_json TEXT NOT NULL, unplanned_json TEXT NOT NULL DEFAULT '[]',
  metrics_json TEXT NOT NULL, narrative TEXT,
  confirmed_at TEXT, rollover_checked INTEGER, needs_recompute INTEGER, change_seq INTEGER, snapshot_fp TEXT,
  version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL
);

CREATE TABLE reminder (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, lead_min INTEGER,
  rule_json TEXT NOT NULL DEFAULT '{}',
  channel TEXT NOT NULL DEFAULT 'inbox', enabled INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE reminder_fire (
  rule_id TEXT NOT NULL, fire_date TEXT NOT NULL, fired_at TEXT,
  ack INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (rule_id, fire_date)
);

-- 这两张表在 stores.ts 里建了，但 P0 没有任何写入方：ICS 导入直接写 routine。
-- 它们服务的是 P1 的订阅同步（见 docs/feature-gap.md §6-8），别据此声称已支持多端日历同步。
CREATE TABLE calendar_account (
  id TEXT PRIMARY KEY, provider TEXT NOT NULL, display_name TEXT,
  synced_at TEXT, enabled INTEGER NOT NULL DEFAULT 1, secret_ref TEXT
);
CREATE TABLE calendar_event (
  id TEXT PRIMARY KEY, account_id TEXT NOT NULL, external_id TEXT NOT NULL,
  title TEXT, start_dt TEXT, end_dt TEXT, location TEXT, raw_json TEXT,
  matched_routine_id TEXT, conflict INTEGER NOT NULL DEFAULT 0,
  UNIQUE(account_id, external_id)
);

-- ─── 知识库（analytics §7 + docs/kb/） ───
CREATE TABLE aspect (
  id TEXT PRIMARY KEY, parent_id TEXT, label TEXT NOT NULL,
  preset_id TEXT, sort INTEGER DEFAULT 0
);
CREATE TABLE lexicon (
  norm_term TEXT PRIMARY KEY, display TEXT NOT NULL,
  aspect TEXT, verb_class TEXT, entity TEXT,
  src TEXT NOT NULL, hits INTEGER NOT NULL DEFAULT 0,
  confirmed INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
);
CREATE TABLE entity (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, aspect TEXT,
  preset_id TEXT, created_at TEXT NOT NULL
);
CREATE TABLE entity_alias (
  alias_norm TEXT NOT NULL, preset_id TEXT NOT NULL,
  entity_id TEXT NOT NULL REFERENCES entity(id),
  src TEXT NOT NULL,
  PRIMARY KEY (alias_norm, preset_id)
);
CREATE TABLE lexicon_conflict (
  norm_term TEXT NOT NULL, a TEXT NOT NULL, b TEXT NOT NULL,
  seen_cnt INTEGER NOT NULL DEFAULT 1, resolved INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (norm_term, a, b)
);
-- 偏差2：本表 analytics.md §7 未收录，列与 docs/kb/build.mjs 输出一一对应
CREATE TABLE vague_term (
  norm_term TEXT PRIMARY KEY, missing TEXT, candidates TEXT,
  concreteness_max INTEGER, probe TEXT, updated_at TEXT NOT NULL
);
CREATE TABLE aspect_merge (
  from_id TEXT NOT NULL, to_id TEXT NOT NULL, merged_at TEXT NOT NULL,
  PRIMARY KEY (from_id, to_id)
);

-- ─── M9 四层流水线（analytics §5、§7） ───
CREATE TABLE classify (
  text_fp TEXT PRIMARY KEY, raw_sample TEXT NOT NULL,
  aspect TEXT, verb_class TEXT, entity TEXT, is_vague INTEGER,
  confidence REAL, src TEXT NOT NULL,
  tokens_in INTEGER DEFAULT 0, tokens_out INTEGER DEFAULT 0,
  batch_id TEXT, created_at TEXT NOT NULL
);
CREATE TABLE metric_bucket (
  scope TEXT NOT NULL, bucket_start TEXT NOT NULL,
  planned_min INTEGER, done_min INTEGER, missed_min INTEGER, baseline_min INTEGER,
  unknown_min INTEGER, excluded_min INTEGER DEFAULT 0, excluded_cnt INTEGER DEFAULT 0,
  unplanned_min INTEGER, adherence REAL, ratio_median REAL,
  planned_cnt INTEGER, done_cnt INTEGER, missed_cnt INTEGER, unknown_cnt INTEGER,
  -- 件数口径：完成度、闸门 0 都按这三列汇总（11-26 用户：有的事就是长有的事就是短，按时间算不合理）
  item_planned_cnt INTEGER, item_done_cnt INTEGER, item_own_cnt INTEGER, item_settled_cnt INTEGER,
  shift_max INTEGER, log_cnt INTEGER, record_trust REAL, coverage REAL,
  kb_version INTEGER, fp_l0 TEXT NOT NULL, computed_at TEXT NOT NULL,
  PRIMARY KEY (scope, bucket_start)
);
CREATE TABLE metric_aspect (
  scope TEXT NOT NULL, bucket_start TEXT NOT NULL, aspect TEXT NOT NULL,
  planned_min INTEGER, done_min INTEGER, missed_min INTEGER, adherence REAL,
  -- 这一类排了几件、做成几件：S1 与报告类目条按件比，不按分钟比
  planned_cnt INTEGER, done_cnt INTEGER,
  n INTEGER, unclassified_min INTEGER DEFAULT 0, fp_l0 TEXT NOT NULL,
  PRIMARY KEY (scope, bucket_start, aspect)
);
CREATE TABLE detector (
  id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0,
  params_json TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, silenced_until TEXT
);
CREATE TABLE insight (
  id TEXT PRIMARY KEY, rule_id TEXT NOT NULL, scope TEXT NOT NULL,
  window_start TEXT NOT NULL, window_end TEXT NOT NULL,
  fp_l1 TEXT NOT NULL, fp_l2 TEXT,
  verdict TEXT NOT NULL, severity TEXT NOT NULL,
  metrics_json TEXT NOT NULL, evidence_json TEXT NOT NULL,
  headline TEXT NOT NULL, action_id TEXT NOT NULL,
  narrative TEXT, narrative_src TEXT NOT NULL DEFAULT 'template',
  model_id TEXT, prompt_version INTEGER,
  tokens_in INTEGER DEFAULT 0, tokens_out INTEGER DEFAULT 0,
  created_at TEXT NOT NULL, delivered_at TEXT, ack TEXT,
  UNIQUE(rule_id, scope, window_start, fp_l1)
);
CREATE TABLE budget_ledger (
  ym TEXT NOT NULL, kind TEXT NOT NULL, calls INTEGER NOT NULL,
  tokens_in INTEGER NOT NULL, tokens_out INTEGER NOT NULL,
  cached_in INTEGER NOT NULL, cost_yuan REAL NOT NULL, charged_at TEXT NOT NULL,
  PRIMARY KEY (ym, kind)
);
CREATE TABLE pricing_config (key TEXT PRIMARY KEY, value REAL NOT NULL, updated_at TEXT);
CREATE TABLE analysis_state (
  scope TEXT PRIMARY KEY, analyzed_through TEXT, last_fp TEXT, updated_at TEXT
);
