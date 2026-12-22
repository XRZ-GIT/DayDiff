/** store 定义：名字、keyPath、index —— IndexedDB 版的 src/db/schema.sql
 *  改这里必须同步改 schema.sql，否则 CLI 验收路径（sqlite3 < seed.sql）与真机存储会分叉。
 */
export interface StoreDef {
  keyPath: string | string[];
  autoIncrement?: boolean;
  indexes: [name: string, keyPath: string | string[], unique?: boolean][];
}

export const STORES: Record<string, StoreDef> = {
  setting: { keyPath: 'key', indexes: [] },
  routine: {
    keyPath: 'id',
    indexes: [['by_preset', 'preset_id'], ['by_source', 'source'], ['by_external', ['source', 'external_id']]],
  },
  preset: { keyPath: 'id', indexes: [] },
  task: {
    keyPath: 'id',
    indexes: [['by_state_due', ['state', 'due_date']], ['by_aspect', ['aspect', 'state']], ['by_parent', 'parent_id']],
  },
  long_constraint: { keyPath: 'id', indexes: [] },
  constraint_event: { keyPath: 'id', indexes: [['by_constraint_at', ['constraint_id', 'occurred_at']], ['by_date', 'date']] },
  plan_slot: {
    keyPath: 'id',
    indexes: [['by_date', 'date'], ['by_task', 'task_id'], ['uq', 'uq_key', true]],
  },
  log_entry: {
    keyPath: 'id',
    indexes: [['by_date', 'date'], ['by_task', 'task_id'], ['by_routine', 'routine_id']],
  },
  outcome: {
    keyPath: 'plan_slot_id',
    indexes: [['by_date_state', ['date', 'state']], ['by_task', 'task_id']],
  },
  outcome_prior: { keyPath: 'key', indexes: [] },
  diff_report: { keyPath: 'date', indexes: [] },
  reminder: { keyPath: 'id', indexes: [['by_enabled', 'enabled']] },
  reminder_fire: { keyPath: ['rule_id', 'fire_date'], indexes: [['by_date', 'fire_date']] },
  calendar_account: { keyPath: 'id', indexes: [] },
  calendar_event: {
    keyPath: 'id',
    indexes: [['uq_external', ['account_id', 'external_id'], true], ['by_routine', 'matched_routine_id']],
  },
  aspect: { keyPath: 'id', indexes: [['by_parent', 'parent_id'], ['by_preset', 'preset_id']] },
  lexicon: {
    keyPath: 'norm_term',
    indexes: [['by_aspect', 'aspect'], ['by_entity', 'entity'], ['by_confirmed', 'confirmed']],
  },
  entity: { keyPath: 'id', indexes: [['by_preset', 'preset_id'], ['by_aspect', 'aspect']] },
  // 偏差1：主键 (alias_norm, preset_id) —— 见 docs/kb/README.md §7 缺口2
  // by_alias 是给解析顺序 manual > 当前底图那一层 > core 用的：一次取回同一个别名的所有归属行
  entity_alias: { keyPath: ['alias_norm', 'preset_id'], indexes: [['by_entity', 'entity_id'], ['by_alias', 'alias_norm']] },
  vague_term: { keyPath: 'norm_term', indexes: [] },
  lexicon_conflict: { keyPath: ['norm_term', 'a', 'b'], indexes: [['by_resolved', 'resolved'], ['by_term', 'norm_term']] },
  aspect_merge: { keyPath: ['from_id', 'to_id'], indexes: [['by_to', 'to_id']] },
  classify: { keyPath: 'text_fp', indexes: [['by_batch', 'batch_id'], ['by_src', 'src']] },
  metric_bucket: { keyPath: ['scope', 'bucket_start'], indexes: [['by_scope', 'scope']] },
  metric_aspect: {
    keyPath: ['scope', 'bucket_start', 'aspect'],
    indexes: [['by_bucket', ['scope', 'bucket_start']]],
  },
  detector: { keyPath: 'id', indexes: [['by_enabled', 'enabled']] },
  insight: {
    keyPath: 'id',
    indexes: [
      ['uq_dedup', ['rule_id', 'scope', 'window_start', 'fp_l1'], true],
      ['by_window', ['scope', 'window_start']],
      ['by_delivered', 'delivered_at'],
    ],
  },
  budget_ledger: { keyPath: ['ym', 'kind'], indexes: [['by_ym', 'ym']] },
  pricing_config: { keyPath: 'key', indexes: [] },
  analysis_state: { keyPath: 'scope', indexes: [] },
};

export const STORE_NAMES = Object.keys(STORES);
