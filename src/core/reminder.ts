// M6 事务提醒（PRD §4.6）：6 条规则的判据与文案，纯函数，不碰库。
// 落库与幂等在 src/db/notify.ts；提醒中心是站内唯一真相源（design P5：不做红点、不做「全部已读」）。
import type { IsoDate, TaskState } from '../types';
import { diffDays, offsetOfMinute, parseHM, spanOf } from './date';
import { ACTIONS, JARGON } from './detect';

export const REMINDER_CAP_DEFAULT = 8;

/** 每条规则一行，设置的默认值也来自这里：设置页与判据共用一张表，避免两处阈值分叉 */
export interface ReminderRule {
  kind: ReminderKind;
  label: string;
  /** 提前量（分钟）；null = 不按提前量 */
  lead_min: number | null;
  /** 触发时刻（HH:MM）；null = 由事件本身决定 */
  at: string | null;
  enabled: 0 | 1;
  priority: number;
}

export type ReminderKind =
  | 'before_routine' | 'plan_start' | 'overdue_shift' | 'day_close' | 'vague_pile' | 'week_report' | 'insight' | 'overflow';

export const REMINDER_RULES: Record<string, ReminderRule> = {
  before_routine: { kind: 'before_routine', label: '日常开始前', lead_min: 10, at: null, enabled: 1, priority: 90 },
  plan_start: { kind: 'plan_start', label: '计划时段开始时', lead_min: 3, at: null, enabled: 1, priority: 80 },
  day_close: { kind: 'day_close', label: '日终结账', lead_min: null, at: '21:30', enabled: 1, priority: 70 },
  overdue_shift: { kind: 'overdue_shift', label: '顺延或过期', lead_min: null, at: null, enabled: 1, priority: 60 },
  week_report: { kind: 'week_report', label: '周报生成', lead_min: null, at: '20:00', enabled: 1, priority: 50 },
  vague_pile: { kind: 'vague_pile', label: '细节还没补的事', lead_min: null, at: null, enabled: 1, priority: 40 },
  insight: { kind: 'insight', label: '看出来的事', lead_min: null, at: null, enabled: 1, priority: 55 },
  overflow: { kind: 'overflow', label: '排得太满', lead_min: null, at: null, enabled: 1, priority: 10 },
};

/** 提醒就地动作 = 结论动作白名单 + 三个跳转；数量上限 2（design：每条 ≤2 个动作） */
export const REMINDER_ACTIONS: Record<string, string> = {
  ...ACTIONS,
  // 收集箱那一页删了（11-24 用户：记一件事不该前后跳转）——「去说清」开的是今日页的排一件事弹层，补齐就在里面
  'view.clarify': '去说清',
  'view.report': '看周报',
  'view.today': '回今日',
};

export interface ReminderSettings {
  before_min: number;
  start_late_min: number;
  day_close_at: string;
  week_report_at: string;
  /** 模糊事压几天、积压几条才提醒 */
  vague_days: number;
  vague_min: number;
  /** 顺延几次才 nag */
  shift_nag: number;
  daily_cap: number;
}

export const DEFAULT_REMINDER_SETTINGS: ReminderSettings = {
  before_min: 10,
  start_late_min: 3,
  day_close_at: '21:30',
  week_report_at: '20:00',
  vague_days: 7,
  vague_min: 3,
  shift_nag: 2,
  daily_cap: REMINDER_CAP_DEFAULT,
};

export interface ReminderInstance {
  routine_id: string;
  title: string;
  start_time: string | null;
  end_time: string | null;
  location: string | null;
  /** 硬约（上课/会议/考试/面试）提前量翻倍，PRD §5.5 */
  hard: boolean;
}

export interface ReminderSlot {
  id: string;
  task_id: string | null;
  title: string;
  start_time: string | null;
  end_time: string | null;
  planned_mode: 'timed' | 'anchor' | 'list';
  minutes: number | null;
  due_date: IsoDate | null;
  shift_count: number;
  state: TaskState;
  /** 该计划块已经有没有对应实录（有就不该再说「该开始了」） */
  has_log: boolean;
  done: boolean;
  skip_start?: boolean;
  /** 具象度 <50 的催办要换成「先拆小」，文案由 softenForVague 出 */
  concreteness?: number;
}

export interface ReminderVague {
  id: string;
  title: string;
  age_days: number;
  concreteness: number;
}

export interface ReminderInsight {
  id: string;
  headline: string;
  action_id: string;
  severity: 'info' | 'good' | 'warn';
}

export interface ReminderCtx {
  date: IsoDate;
  /** 当前时刻（HH:MM）。日切前几分钟归前一天，由调用方用 dayKeyFor 折算后传进来 */
  now: string;
  cut_hour?: number;
  settings?: Partial<ReminderSettings>;
  instances?: ReminderInstance[];
  slots?: ReminderSlot[];
  vague?: ReminderVague[];
  /** 今天的对账单；null = 还没跑过 */
  report?: { confirmed_at: string | null; pending_cnt: number } | null;
  insights?: ReminderInsight[];
  /** 周报只在本周最后一天发 */
  is_week_end?: boolean;
  /** 已关闭的规则 kind（reminder.enabled=0） */
  off?: string[];
}

export interface ReminderDraft {
  /** reminder_fire 的幂等键前缀：kind + ':' + 目标 id，同一天同目标只发一次 */
  rule_id: string;
  kind: ReminderKind;
  /** 到点才进列表；null = 出现即提醒 */
  at: string | null;
  text: string;
  actions: string[];
  task_id: string | null;
  plan_slot_id: string | null;
  priority: number;
  /** 同任务被多条规则命中时，被合并掉的那些 kind（详情要如实说出来） */
  merged: string[];
}

export interface ReminderResult {
  items: ReminderDraft[];
  /** 被日预算挤掉、折叠成一条摘要的条数 */
  dropped: number;
  /** 没开的口也要留痕：设置页与自测都靠它 */
  skipped: { kind: string; why: string }[];
}

const P = (s: Partial<ReminderSettings> | undefined): ReminderSettings => ({ ...DEFAULT_REMINDER_SETTINGS, ...(s ?? {}) });
const mins = (hm: string | null) => (hm == null ? null : parseHM(hm));
/** 字数按 PRD 的一句话来卡：提醒是细条，不是段落 */
const MAX_TEXT = 26;

/** 装得下就原样印；装不下才去空格截断——事务名是用户写的，不该被改写 */
function trim(title: string, budget: number): string {
  if (title.length <= budget) return title;
  const t = title.replace(/\s+/g, '');
  return t.length <= budget ? t : t.slice(0, Math.max(1, budget - 1)) + '…';
}

/**
 * 提醒文案的可读性检查：借闸门 6 的长度与术语判据，但不要求带数字——
 * 「本周报告已生成」这类没有数字的句子在提醒里是合法的。
 */
export function gateReminder(text: string, actions: string[]): string | null {
  if (text.length > MAX_TEXT) return 'too_long';
  for (const w of JARGON) if (text.includes(w)) return 'jargon:' + w;
  if (!actions.length || actions.length > 2) return 'bad_actions';
  for (const a of actions) if (!REMINDER_ACTIONS[a]) return 'unknown_action:' + a;
  return null;
}

interface DraftInit {
  at: string | null; text: string; actions: string[];
  task_id: string | null; plan_slot_id: string | null;
  /** 幂等键的尾巴：默认取计划块或事务，结论类要按 insight id 走 */
  key?: string;
  priority?: number;
}

/** rule_id = kind + ':' + 目标，reminder_fire 的 (rule_id, fire_date) 主键因此能保住「同一天同一件事只提一次」 */
function ruleDraft(kind: ReminderKind, d: DraftInit): ReminderDraft {
  const rule = REMINDER_RULES[kind];
  const target = d.key ?? d.plan_slot_id ?? d.task_id ?? '-';
  return { rule_id: kind + ':' + target, kind, priority: d.priority ?? rule.priority, merged: [], ...d };
}

function beforeRoutine(ctx: ReminderCtx, s: ReminderSettings, off: Set<string>, out: ReminderDraft[], skip: ReminderResult['skipped']) {
  for (const ins of ctx.instances ?? []) {
    const start = mins(ins.start_time);
    if (start == null) continue;                       // 全天事件没有「提前几分钟」
    if (off.has('before_routine')) { skip.push({ kind: 'before_routine', why: 'off' }); continue; }
    const lead = ins.hard ? Math.max(s.before_min, 30) : s.before_min;   // 硬约默认提前 30 分钟
    const left = start - mins(ctx.now)!;
    if (left <= 0 || left > lead) continue;
    const tail = '，还有 ' + left + ' 分钟';
    const head = trim(ins.title, MAX_TEXT - tail.length - (ins.location ? ins.location.length + 1 : 0));
    out.push(ruleDraft('before_routine', {
      at: toAt(start - lead),
      text: head + (ins.location ? ' ' + trim(ins.location, 8) : '') + tail,
      actions: ['timer.one'],
      task_id: null, plan_slot_id: null, key: ins.routine_id,
    }));
  }
}

const toAt = (m: number | null) => (m == null ? null : String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'));

function planStart(ctx: ReminderCtx, s: ReminderSettings, off: Set<string>, out: ReminderDraft[], skip: ReminderResult['skipped']) {
  if (off.has('plan_start')) { skip.push({ kind: 'plan_start', why: 'off' }); return; }
  if (ctx.report?.confirmed_at) return;
  const cut = ctx.cut_hour ?? 4;
  const now = offsetOfMinute(mins(ctx.now)!, cut);
  for (const sl of ctx.slots ?? []) {
    if (sl.has_log || sl.done || sl.skip_start || sl.state === 'dropped') continue;
    if (!sl.start_time || !sl.end_time || sl.planned_mode !== 'timed') continue;
    const span = spanOf({ start_time: sl.start_time, end_time: sl.end_time }, cut);
    if (now - span.start < s.start_late_min || now >= span.end) continue;
    out.push(ruleDraft('plan_start', {
      at: toAt((mins(sl.start_time)! + s.start_late_min) % 1440),
      text: '该做「' + trim(sl.title, MAX_TEXT - 8) + '」了',
      actions: ['timer.one', 'task.tomorrow'],
      task_id: sl.task_id, plan_slot_id: sl.id,
    }));
  }
}

function overdueShift(ctx: ReminderCtx, s: ReminderSettings, off: Set<string>, out: ReminderDraft[], skip: ReminderResult['skipped']) {
  if (off.has('overdue_shift')) { skip.push({ kind: 'overdue_shift', why: 'off' }); return; }
  const seen = new Set<string>();
  for (const sl of ctx.slots ?? []) {
    if (!sl.task_id || sl.done || sl.state === 'dropped' || sl.state === 'someday' || seen.has(sl.task_id)) continue;
    const toDue = sl.due_date ? diffDays(ctx.date, sl.due_date) : null;   // 正=还剩几天，负=已过期
    const shifted = sl.shift_count >= s.shift_nag;
    let text: string | null = null;
    let actions = ['task.split', 'task.drop'];
    if (shifted) text = '「' + trim(sl.title, MAX_TEXT - 12) + '」已顺延 ' + sl.shift_count + ' 次';
    else if (toDue != null && toDue < 0) text = '「' + trim(sl.title, MAX_TEXT - 10) + '」过期 ' + -toDue + ' 天了';
    else if (toDue === 0) text = '「' + trim(sl.title, MAX_TEXT - 5) + '」今天到期';
    else if (toDue != null && toDue <= 3) { text = '「' + trim(sl.title, MAX_TEXT - 9) + '」还剩 ' + toDue + ' 天到期'; actions = ['timer.one', 'task.tomorrow']; }
    if (!text) continue;
    seen.add(sl.task_id);
    out.push(ruleDraft('overdue_shift', {
      at: null, text, actions, task_id: sl.task_id, plan_slot_id: sl.id,
      key: sl.task_id + ':' + (shifted ? 'shift' : 'due'),
    }));
  }
}

function dayClose(ctx: ReminderCtx, s: ReminderSettings, off: Set<string>, out: ReminderDraft[], skip: ReminderResult['skipped']) {
  if (!ctx.report || ctx.report.confirmed_at) return;                 // 结过账就闭嘴
  if (!ctx.report.pending_cnt) return;
  if (off.has('day_close')) { skip.push({ kind: 'day_close', why: 'off' }); return; }
  if (mins(ctx.now)! < mins(s.day_close_at)!) return;
  out.push(ruleDraft('day_close', {
    at: s.day_close_at,
    text: '还差 ' + ctx.report.pending_cnt + ' 条没对账，30 秒结个账',
    actions: ['settle.day', 'ask.unknown'],
    task_id: null, plan_slot_id: null,
  }));
}

function vaguePile(ctx: ReminderCtx, s: ReminderSettings, off: Set<string>, out: ReminderDraft[], skip: ReminderResult['skipped']) {
  if (off.has('vague_pile')) { skip.push({ kind: 'vague_pile', why: 'off' }); return; }
  const piled = (ctx.vague ?? []).filter(v => v.age_days > s.vague_days);
  if (piled.length < s.vague_min) return;
  out.push(ruleDraft('vague_pile', {
    at: null,
    text: '还有 ' + piled.length + ' 件事只写了一句话，补一句对账更准',
    actions: ['view.clarify', 'task.split'],
    task_id: null, plan_slot_id: null,
  }));
}

function weekReport(ctx: ReminderCtx, s: ReminderSettings, off: Set<string>, out: ReminderDraft[], skip: ReminderResult['skipped']) {
  if (!ctx.is_week_end) return;
  if (off.has('week_report')) { skip.push({ kind: 'week_report', why: 'off' }); return; }
  if (mins(ctx.now)! < mins(s.week_report_at)!) return;
  out.push(ruleDraft('week_report', {
    at: s.week_report_at, text: '本周报告已生成', actions: ['view.report'], task_id: null, plan_slot_id: null,
  }));
}

function insightRules(ctx: ReminderCtx, off: Set<string>, out: ReminderDraft[]) {
  if (off.has('insight')) return;
  for (const ins of ctx.insights ?? []) {
    out.push(ruleDraft('insight', {
      at: null,
      // 结论的 headline 已经过闸门 6，这里只防住超长尾巴把细条撑破
      text: ins.headline.length > MAX_TEXT ? ins.headline.slice(0, MAX_TEXT - 1) + '…' : ins.headline,
      actions: [ins.action_id], task_id: null, plan_slot_id: null,
      key: ins.id,
      priority: REMINDER_RULES.insight.priority + (ins.severity === 'good' ? -20 : 0),
    }));
  }
}

/**
 * 同任务多规则命中 → 合并成 1 条取最高优先级（PRD §5.5）；
 * 然后按日预算截断，挤掉的折成一条摘要，而不是悄悄丢掉。
 */
export function dueReminders(ctx: ReminderCtx): ReminderResult {
  const s = P(ctx.settings);
  const off = new Set(ctx.off ?? []);
  const raw: ReminderDraft[] = [];
  const skip: ReminderResult['skipped'] = [];
  const now = mins(ctx.now)!;
  beforeRoutine(ctx, s, off, raw, skip);
  planStart(ctx, s, off, raw, skip);
  overdueShift(ctx, s, off, raw, skip);
  dayClose(ctx, s, off, raw, skip);
  vaguePile(ctx, s, off, raw, skip);
  weekReport(ctx, s, off, raw, skip);
  insightRules(ctx, off, raw);

  const fired = raw.filter(d => d.at == null || mins(d.at)! <= now);
  const byTask = new Map<string, ReminderDraft>();
  const merged: ReminderDraft[] = [];
  for (const d of fired) {
    if (!d.task_id) { merged.push(d); continue; }
    const cur = byTask.get(d.task_id);
    if (!cur) { byTask.set(d.task_id, d); continue; }
    const [win, lose] = d.priority > cur.priority ? [d, cur] : [cur, d];
    win.merged = [...win.merged, lose.kind, ...lose.merged];
    if (win === d) byTask.set(d.task_id, d);
  }
  const items = [...merged, ...byTask.values()].sort((a, b) => b.priority - a.priority || (a.at ?? '').localeCompare(b.at ?? ''));
  const keep = items.slice(0, s.daily_cap);
  const dropped = items.length - keep.length;
  if (dropped > 0) {
    keep.push(ruleDraft('overflow', {
      at: null,
      text: '还有 ' + dropped + ' 条提醒，去提醒中心看',
      actions: ['view.today'], task_id: null, plan_slot_id: null,
    }));
  }
  return { items: keep, dropped, skipped: dedupeSkip(skip) };
}

const dedupeSkip = (skip: ReminderResult['skipped']) => {
  const seen = new Set<string>();
  return skip.filter(x => (seen.has(x.kind + x.why) ? false : (seen.add(x.kind + x.why), true)));
};

/** 细节太少时，提醒文案换成「先拆小」而不是催办（PRD §4.7 11-24 改口径：分数不拦录入，只改措辞） */
export const VAGUE_SOFTEN_BELOW = 50;

export function softenForVague(d: ReminderDraft, task: { title: string; concreteness: number }): ReminderDraft {
  if (task.concreteness >= VAGUE_SOFTEN_BELOW) return d;
  return { ...d, text: '「' + trim(task.title, MAX_TEXT - 11) + '」细节还少，先拆小', actions: ['task.split'] };
}
