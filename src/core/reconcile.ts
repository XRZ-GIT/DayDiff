// 对账内核（PRD §4.4 + analytics §3.0）：匹配 6 步 → 结局推断 → 7 桶 → 指标。
// 纯函数：不读库、不取当前时间——种子与真机走同一条路径，§9「桶账对得上」才是同一套代码在自证。
//
// 三处文档没写死、实现必须选一个的口径，选完就钉在这里：
// 1) 底图块（plan_slot.source='routine'）不进 7 桶、不进 planned_min。周期事务「由底图自动成实」
//    （analytics §3.0 第一句）；把它们算成未确认会让 record_trust 常年趋零、闸门 0 永远关着。占用改记 baseline_min。
// 2) 带 routine_id 且没绑 task 的实录同样属于底图，既不算计划也不算「计划外」——
//    否则黑洞榜被上课时长淹没，interruption 变成一个恒定的没意义的数。
// 3) task.state='dropped' 留在分母里：文档只授权 excluded 扣分母；主动放弃要进「一直没完成」，而不是从统计里消失。
import type { Bucket, DiffItem, EvidenceItem, LogEntryRow, OutcomeRow, PlanSlotRow, TaskRow } from '../types';
import { formatDuration, mergeSpans, overlapRatio, spanOf } from './date';
import { titleSimilar } from './normalize';

/** 低于这个置信度的匹配只是猜测，不许自动定案（PRD §3.2 关键点 2） */
export const CONFIRM_CONFIDENCE = 0.75;
/** 第 3 步（只靠时间重叠）永远压在定案线以下：宁可多问一次，不把巧合算成完成 */
const STEP3_CONF_CAP = 0.7;
const RATIO_OVER = 1.3;
const RATIO_EARLY = 0.7;
const OVERLAP_BAR = 0.3;      // 「时段重叠 ≥30%」按两端较短的一边算（date.ts 的 overlapRatio）：5min 打卡落在 4h 计划里算重叠，但只给到低置信等用户点
const COVER_MISSED = 0.7;     // 排他占用：计划时段被别的事盖掉 ≥70% 才算反向证据
const DENSITY_FLOOR = 0.4;    // 当天记录数 < 中位数×0.4 → 这天整体没在记，一律不判 missed
const NON_WORK_ASPECTS = ['life', 'health', 'social'];
const NON_WORK_KINDS = ['life', 'break', 'sleep'];
export const ALL_BUCKETS: Bucket[] = ['done', 'overrun', 'early', 'partial', 'shifted', 'missed', 'unknown', 'unplanned', 'excluded', 'dropped'];

/** 清单式计划与「时长未知」的实录没有时段：给一个空 Span，下游靠 minutes=0 判「没有基准」 */
function spanOfMaybe(start: string | null, end: string | null) {
  return start && end ? spanOf({ start_time: start, end_time: end }) : { start: 0, end: 0, minutes: 0 };
}

/** 日常里只有「被占用」那三类算底图：上课、排班、通勤躲不开，本来就不欠账（PRD §4.4 表下） */
export const FIXED_ROUTINE_CATS = ['class', 'shift', 'commute'];

/** 查不到 category（日常已删、或旧数据没写 routine_id）时按老口径算底图——宁可少问，别凭空多出一条待判 */
const occupiesDay = (id: string | null | undefined, cats: Record<string, string>) =>
  id == null || cats[id] == null ? true : FIXED_ROUTINE_CATS.includes(cats[id]);

/**
 * 底图格：来自日常 **且** 那条日常是固定占用。
 * 自主日常（健身、背单词、练两天休一天）是「计划要做的事」，必须进 7 桶与待判队列——
 * 11-24 之前这里只看 source，用户的日常因此全被当成课表，对不上账（用户原话「日常事情无法对账？」）。
 */
export const isBaselineSlot = (s: PlanSlotRow, cats: Record<string, string> = {}) =>
  s.source === 'routine' && occupiesDay(s.routine_id ?? /^base:[^:]+:(.+)$/.exec(s.id)?.[1], cats);

/** 底图实录同理：健身记下来那段是「做掉的东西」，要能认领回计划格，不能当占用抹掉 */
export const isBaselineLog = (l: LogEntryRow, cats: Record<string, string> = {}) =>
  Boolean(l.routine_id) && !l.task_id && occupiesDay(l.routine_id, cats);

export function planMinutes(slot: PlanSlotRow): number {
  return slot.minutes ?? spanOfMaybe(slot.start_time, slot.end_time).minutes;
}

export function logMinutes(log: LogEntryRow): number {
  return log.minutes || spanOfMaybe(log.start_time, log.end_time).minutes;
}

export const aspectTop = (aspect: string | null): string | null => (aspect ? aspect.split('/')[0] : null);

function timeMatch(plan: PlanSlotRow, log: LogEntryRow): { ok: boolean; conf: number } {
  const ratio = overlapRatio(spanOfMaybe(plan.start_time, plan.end_time), spanOfMaybe(log.start_time, log.end_time));
  return { ok: ratio >= OVERLAP_BAR, conf: ratio };
}

export interface ReconcileInput {
  date: string;
  slots: PlanSlotRow[];
  logs: LogEntryRow[];
  tasks: TaskRow[];
  /** routine.id → category：底图只该是「被占用」那类日常，判定链每一层都要查得到 */
  routineCats?: Record<string, string>;
  /** 今日页的开放账本里，未记录的自主日常仍在等待执行或补记。 */
  archived?: boolean;
  deferRoutineMisses?: boolean;
  /** 既有裁定：decided_by='user' 覆盖一切信号推断（analytics §3.0 信号表最后一行） */
  outcomes?: OutcomeRow[];
  /** 用显式的来源关联识别顺延，也兼容只在目标格记录来源的旧数据。 */
  laterSlots?: PlanSlotRow[];
  /** 该日之后的实录：交付物命中与后继事务的证据 */
  laterLogs?: LogEntryRow[];
  /** 该用户每天记录条数的中位数（密度信号） */
  medianLogCnt?: number;
  /** 个人先验：历史上被确认「其实是做了没记」的比例，越高越不敢判 missed */
  forgetRate?: number;
}

export interface DayMetrics {
  planned_min: number;
  /** 未扣「不计入」的计划总时长：闸门 0 的分母 */
  planned_gross_min: number;
  planned_work_min: number;
  actual_min: number;
  actual_work_min: number;
  baseline_min: number;
  done_min: number;
  inferred_min: number;
  confirmed_min: number;
  missed_min: number;
  unknown_min: number;
  unplanned_min: number;
  excluded_min: number;
  excluded_cnt: number;
  done_cnt: number;
  missed_cnt: number;
  unknown_cnt: number;
  shift_cnt: number;
  planned_cnt: number;
  adherence: number | null;
  record_trust: number | null;
  realism: number | null;
  interruption: number | null;
  score: number | null;
  /** 件数口径：没定时长的事按「排几件、做成几件」说，不塞进分钟比率（用户 11-26） */
  item_planned_cnt: number;
  item_done_cnt: number;
  item_rate: number | null;
  /** 闸门 0 的分子分母：自己排的事有几件已经判定完（含「不计入」），自主日常不进它 */
  item_own_cnt: number; item_settled_cnt: number;
  /** 这批里没有时间基准的件数，以及它们实际花掉的分钟——时间口径不收，但账要看得见 */
  timeless_cnt: number;
  timeless_min: number;
  /** score 为什么不显示：闸门 0（可信度不足）／一件都没排过／完全没记录 */
  score_gate: 'ok' | 'low_trust' | 'no_plan' | 'no_record';
  minutes_by_bucket: Record<Bucket, number>;
  cnt_by_bucket: Record<Bucket, number>;
}

export interface ReconcileResult {
  date: string;
  items: DiffItem[];
  unplanned: DiffItem[];
  metrics: DayMetrics;
  narrative: string;
}

interface Hit { logs: LogEntryRow[]; step: 0 | 1 | 2 | 3; conf: number }

/** PRD §4.4 的匹配表：先命中先定案，每一步只处理上一步剩下的 */
export function matchDay(
  slots: PlanSlotRow[],
  logs: LogEntryRow[],
  taskOf: (id: string | null) => TaskRow | undefined,
  shiftedSlots: ReadonlyMap<string, string> = new Map(),
): { bySlot: Map<string, Hit>; restLogs: LogEntryRow[] } {
  const pool = logs.map(log => ({ log, taken: false }));
  const bySlot = new Map<string, Hit>();
  const titleOfSlot = (s: PlanSlotRow) => taskOf(s.task_id)?.title ?? '';
  const titleOfLog = (l: LogEntryRow) => taskOf(l.task_id)?.title ?? l.note ?? '';
  const entityOf = (s: PlanSlotRow) => taskOf(s.task_id)?.entity ?? '';

  const claim = (slot: PlanSlotRow, entry: { log: LogEntryRow; taken: boolean }, step: 0 | 1 | 2 | 3, conf: number) => {
    entry.taken = true;
    const prev = bySlot.get(slot.id);
    if (!prev) bySlot.set(slot.id, { logs: [entry.log], step, conf });
    else {
      prev.logs.push(entry.log);
      prev.step = Math.min(prev.step, step) as 0 | 1 | 2 | 3;
      prev.conf = Math.max(prev.conf, conf);
    }
  };

  // 步 0：log 显式绑了同一个 task（计时器路径），不看时段
  for (const slot of slots) {
    if (!slot.task_id) continue;
    for (const e of pool) if (!e.taken && e.log.task_id === slot.task_id) claim(slot, e, 0, 1);
  }
  // 步 1：同一 task 且时段重叠——只在「一件事排了两格、录了三段」时才会走到这里
  for (const slot of slots) {
    if (!slot.task_id) continue;
    for (const e of pool) {
      if (e.taken || e.log.task_id !== slot.task_id) continue;
      const t = timeMatch(slot, e.log);
      if (t.ok) claim(slot, e, 1, t.conf);
    }
  }
  // 步 2：标题相似 + 时段重叠。清单式计划没有时段，靠标题或实体认领（design §3.5）
  for (const slot of slots) {
    const st = titleOfSlot(slot);
    if (!st) continue;
    // 只有整段时段才能拿时间当闸门：anchor（14:00 开会，没定几点散）没有区间，
    // 要求重叠等于要求它匹配不上，于是那条实录会被判成「计划外」。
    const listMode = !slot.start_time || !slot.end_time;
    for (const e of pool) {
      if (e.taken) continue;
      const sim = titleSimilar(st, titleOfLog(e.log));
      const entityHit = Boolean(entityOf(slot) && titleOfLog(e.log).includes(entityOf(slot)));
      if (!sim.hit && !entityHit) continue;
      if (!listMode) {
        const t = timeMatch(slot, e.log);
        if (!t.ok) continue;
        claim(slot, e, 2, Math.min(0.9, sim.score));
      } else {
        claim(slot, e, 2, Math.min(0.8, Math.max(sim.score, entityHit ? 0.6 : 0)));
      }
    }
  }
  // 步 3：仅时间重叠，且该 log 没关联 task → 「你可能在做这件事」，进待确认
  // 置信一律压在自动定案线以下：重叠率再高也只是猜（时段是物理上的巧合，不是你在做这件事的证据）
  for (const slot of slots) {
    if (!slot.start_time || (shiftedSlots.has(slot.id) && !slot.shifted_after_close)) continue;
    for (const e of pool) {
      if (e.taken || e.log.task_id || !e.log.start_time) continue;
      const t = timeMatch(slot, e.log);
      if (t.ok) claim(slot, e, 3, Math.min(STEP3_CONF_CAP, t.conf));
    }
  }
  return { bySlot, restLogs: pool.filter(e => !e.taken).map(e => e.log) };
}

export interface EvidenceCtx {
  date: string;
  task: TaskRow | undefined;
  /** 当天与这条计划时段有交集的其他实录（排他占用信号用） */
  coverLogs: LogEntryRow[];
  laterLogs: LogEntryRow[];
  /** 该用户「做了没记」的历史比例，越大越不敢判 missed */
  forget: number;
  /** 当天记录密度不足：这一天一律不判 missed */
  lowDensity: boolean;
  logCnt: number;
  medianLogCnt: number;
}

function keywords(text: string): string[] {
  return text.split(/[\s,，、;；。+/（）()]+/).filter(w => w.length >= 2);
}

/** 计划时段被「别的事」盖住的比例——反向证据里唯一能算硬的信号（analytics §3.0 强证据第一行） */
function coverRatio(slot: PlanSlotRow, others: LogEntryRow[]): number {
  const ps = spanOfMaybe(slot.start_time, slot.end_time);
  if (!ps.minutes) return 0;
  // 两段实录互相重叠时不能重复计时长，先合并再量
  const merged = mergeSpans(others.map(l => spanOfMaybe(l.start_time, l.end_time)).filter(s => s.minutes > 0));
  const covered = merged.reduce((sum, m) => sum + Math.max(0, Math.min(ps.end, m.end) - Math.max(ps.start, m.start)), 0);
  return Math.min(1, covered / ps.minutes);
}

export interface Inference {
  state: 'missed' | 'done_inferred' | 'unknown';
  conf: number;
  evidence: EvidenceItem[];
  reason: string;
}

/** 只靠本库已有数据推结局；unknown 是合法终态，宁可不说也不冤枉（analytics §3.0 硬约束 1） */
export function inferOutcome(slot: PlanSlotRow, ctx: EvidenceCtx): Inference {
  const ev: EvidenceItem[] = [];
  const task = ctx.task;

  const cover = coverRatio(slot, ctx.coverLogs);
  if (cover >= COVER_MISSED) ev.push({ signal: 'exclusive_occupancy', strength: 'strong', value: 0.85, note: '这段时间有 ' + Math.round(cover * 100) + '% 被别的事占着' });
  const deliverable = task?.deliverable ?? '';
  if (deliverable) {
    const kw = keywords(deliverable);
    const hit = ctx.laterLogs.find(l => (l.note ?? '').length > 0 && kw.some(k => (l.note as string).includes(k)));
    if (hit) ev.push({ signal: 'deliverable_hit', strength: 'strong', value: 0.8, note: '之后一条记录里出现了「' + deliverable + '」的成果' });
  }
  if (task?.entity) {
    const later = ctx.laterLogs.find(l => l.note && l.note.includes(task.entity ?? '—'));
    if (later) ev.push({ signal: 'successor', strength: 'strong', value: 0.7, note: '同一件「' + task.entity + '」的后续事后来被记录过' });
  }
  if (task?.due_date && task.due_date < ctx.date) {
    ev.push({ signal: 'overdue_no_move', strength: 'weak', value: 0.5, note: '过了期限 ' + (task.due_date === ctx.date ? '就是今天' : task.due_date) + '，之后没动静' });
  }

  // 密度闸门：这天整体没在记 → 当天全部未记录项一律不判 missed
  if (ctx.lowDensity) {
    return {
      state: 'unknown',
      conf: 0.2,
      evidence: [...ev, { signal: 'low_density', strength: 'medium', value: ctx.logCnt / Math.max(1, ctx.medianLogCnt), note: '当天只记了 ' + ctx.logCnt + ' 条，不足你中位数 ' + ctx.medianLogCnt + ' 条的四成' }],
      reason: '这一天你基本没记录，判不出做没做',
    };
  }

  const bar = 0.5 + 0.4 * ctx.forget;   // forget_rate 越高，missed 的证据阈值越严
  const against = ev.filter(e => e.signal === 'exclusive_occupancy' || e.signal === 'overdue_no_move');
  const forward = ev.filter(e => e.signal === 'deliverable_hit' || e.signal === 'successor');
  const best = against.reduce((a, b) => (a.value >= b.value ? a : b), { value: 0, signal: '', note: '' } as EvidenceItem);

  if (best.signal && best.value >= bar) {
    return { state: 'missed', conf: best.value, evidence: ev, reason: best.note };
  }
  if (forward.length) {
    return { state: 'done_inferred', conf: forward[0].value, evidence: ev, reason: forward[0].note };
  }
  if (best.signal) {
    return {
      state: 'unknown',
      conf: 0.35,
      evidence: ev,
      reason: '你常有 ' + Math.round(ctx.forget * 100) + '% 的事是做了没记，只凭「' + best.note + '」不敢判没做',
    };
  }
  return { state: 'unknown', conf: 0.2, evidence: ev, reason: '当天没有足够记录，需要确认做没做' };
}

const RULED: Record<string, string> = { done: '做了', partial: '没做完', missed: '没做', excluded: '不计入', dropped: '已放弃' };

/** 推断结果 → 桶：顺延要有「再排」证据才单列，推定完成仍摆「已完成」但带推定角标（design §3.4） */
function bucketOfRatio(planned: number, actual: number, taskDone: boolean): Bucket | 'unfinished' {
  if (planned <= 0) return 'unfinished';
  const ratio = actual / planned;
  if (ratio > RATIO_OVER) return 'overrun';
  if (ratio < RATIO_EARLY) return taskDone ? 'early' : 'unfinished';
  return 'done';
}

function classifyPlan(
  slot: PlanSlotRow,
  hit: Hit | undefined,
  task: TaskRow | undefined,
  ruled: OutcomeRow | undefined,
  ctx: EvidenceCtx,
  shiftedTo?: string,
  deferRoutineMisses?: boolean,
  deadlineReceipt = false,
  archived = false,
): DiffItem {
  const planned = planMinutes(slot);
  const logs = hit?.logs ?? [];
  const actual = logs.reduce((s, l) => s + logMinutes(l), 0);
  const top = aspectTop(task?.aspect ?? null);
  // 「只算 work 类」（PRD §4.4）+「kind=life/break 不进完成率分母」（§4.3）：吃饭睡觉不能算成没学习
  const kinds = logs.map(l => l.kind);
  const work = !(top && NON_WORK_ASPECTS.includes(top)) && !(kinds.length > 0 && kinds.every(k => NON_WORK_KINDS.includes(k)));
  const base = {
    plan_slot_id: slot.id,
    task_id: slot.task_id,
    title: task?.title ?? '没绑事务的时段',
    planned_min: planned,
    actual_min: actual,
    delta_min: actual - planned,
    log_ids: logs.map(l => l.id),
    aspect_top: top,
    match_step: hit ? hit.step : null,
    work,
    ...(shiftedTo ? { shifted_to: shiftedTo } : {}),
  } as Pick<DiffItem, 'plan_slot_id' | 'task_id' | 'title' | 'planned_min' | 'actual_min' | 'delta_min' | 'log_ids' | 'aspect_top' | 'match_step' | 'work'>;

  // 用户的裁定覆盖所有信号推断，且不重新推断（analytics §3.0 硬约束 1、design §3.4）
  if (ruled?.decided_by === 'user' && ruled.state !== 'unknown') {
    const state = ruled.state;
    const bucket: Bucket = state === 'done_inferred' ? 'done' : state;
    return { ...base, bucket, outcome: state, confidence: 1,
      evidence: [{ signal: 'explicit_confirm', strength: 'strong', value: 1, note: '你判定：' + (RULED[state] ?? state) }],
      reason: '已由你判定，不再推断' };
  }
  if (shiftedTo && !slot.shifted_after_close) {
    const reason = '已顺延到 ' + shiftedTo;
    return { ...base, bucket: 'shifted', outcome: 'shifted', confidence: 1,
      evidence: [{ signal: 'reschedule', strength: 'strong', value: 1, note: reason }], reason };
  }
  // 旧事项的最终去向不回填到过去每个计划，保留原有的人工判定与实录。
  if ((archived || slot.date <= (task?.recovered_through ?? '')) && !hit && !deadlineReceipt) {
    return { ...base, work: false, bucket: 'unknown', outcome: 'unknown', confidence: 0, evidence: [], reason: '已归档，未确认结果，不计入完成率' };
  }
  if (task?.state === 'dropped' && !task.recovered_through) {
    return { ...base, bucket: 'dropped', outcome: 'dropped', confidence: 1, evidence: [{ signal: 'task_dropped', strength: 'strong', value: 1, note: '你把这件事标成了不做了' }], reason: '主动放弃，进「一直没完成」，不算遗漏' };
  }

  const completedOn = task?.deadline_completed_ledger ?? task?.deadline_completed_on ?? task?.finished_book;
  if (completedOn && slot.date >= completedOn && (deadlineReceipt || !hit || hit.conf < CONFIRM_CONFIDENCE)) {
    const state = deadlineReceipt ? 'done' : 'excluded';
    const reason = task?.finished_book ? (state === 'done' ? '已完成整个目标' : '目标已结束，这条排期不再计入') :
      state === 'done' ? '已在截止事项里标记完成' : '截止事项已完成，这条排期不再计入';
    return { ...base, bucket: state, outcome: state, confidence: 1,
      evidence: [{ signal: 'explicit_confirm', strength: 'strong', value: 1, note: reason }], reason };
  }

  if (hit && hit.conf >= CONFIRM_CONFIDENCE) {
    // 没定时长的事没有比值可言，只能问「做没做」：有记录对上就是做了（用户 11-26：没有时间的事不该按时间来）。
    // 硬套比值会把它挂成待判，一天排五六件不定长的事就永远结不完账。
    if (planned <= 0) {
      const confident = hit.step <= 1;
      return { ...base, bucket: 'done', outcome: confident ? 'done' : 'done_inferred', confidence: hit.conf, est_missing: true,
        evidence: [{ signal: 'match_step_' + hit.step, strength: confident ? 'strong' : 'medium', value: hit.conf,
          note: '这件没定时长，按有没有记录算（匹配第 ' + hit.step + ' 步，置信 ' + Math.round(hit.conf * 100) + '%）' }],
        reason: confident ? '没定时长，有实录对上就算做了' : '没定时长，且只是猜对上号——要你点一下才算' };
    }
    const bucket = bucketOfRatio(planned, actual, task?.state === 'done' && (!task.finished_book || slot.date >= task.finished_book));
    if (bucket === 'unfinished') {
      return { ...base, bucket: 'unknown', outcome: 'unknown', confidence: hit.conf,
        evidence: [], reason: '已有实录，请确认是做完了还是只做了一部分' };
    }
    const confident = hit.step <= 1;
    return { ...base, bucket,
      outcome: confident ? 'done' : 'done_inferred',
      confidence: hit.conf,
      evidence: [{ signal: 'match_step_' + hit.step, strength: confident ? 'strong' : 'medium', value: hit.conf, note: '匹配第 ' + hit.step + ' 步，置信 ' + Math.round(hit.conf * 100) + '%' }],
      reason: bucket === 'overrun' ? '实际超出计划三成以上' : bucket === 'early' ? '提前收工，说明当初估多了' : '有直接实录' };
  }

  if (hit) {
    // 自主日常按「匹配到什么程度」定案：时间对上了就算做了，不再挂成未确认拖住整周结论（11-24 用户拍板）
    if (slot.source === 'routine') {
      return { ...base, bucket: 'done', outcome: 'done_inferred', confidence: hit.conf, est_missing: planned <= 0,
        evidence: [{ signal: 'match_step_' + hit.step, strength: 'weak', value: hit.conf, note: '日常按时间对上（置信 ' + Math.round(hit.conf * 100) + '%），要改点一下' }],
        reason: '按实录对上算做了' };
    }
    // 低置信匹配不许自动定案：留在「未确认」里等用户点（PRD §4.4 表下那段）
    return { ...base, bucket: 'unknown', outcome: 'done_inferred', confidence: hit.conf, est_missing: planned <= 0,
      evidence: [{ signal: 'match_step_' + hit.step, strength: 'weak', value: hit.conf, note: '匹配第 ' + hit.step + ' 步（' + (hit.step === 3 ? '只靠时间重叠' : '标题相似') + '），置信 ' + Math.round(hit.conf * 100) + '%' }],
      reason: '只是猜测对上号，要你点一下才算' };
  }
  if (slot.source === 'routine' && deferRoutineMisses) {
    return { ...base, bucket: 'unknown', outcome: 'unknown', confidence: 0, evidence: [], reason: '这条日常还没有实录' };
  }
  const inf = inferOutcome(slot, ctx);
  // 固定占用（上课/排班/通勤）走不到这里——它被 isBaselineSlot 剔出去了。所以到这里的 routine 格就是自主日常：
  // 用户拍板「那天没记下来就算没做」，别让它挂成未确认把整周的可信度拖到闸门 0 以下（仍可一键改判）。
  const autoDaily = slot.source === 'routine' && inf.state === 'unknown';
  const state = autoDaily ? 'missed' : inf.state;
  const bucket: Bucket = state === 'done_inferred' ? 'done' : state;
  return { ...base, bucket, outcome: state, confidence: autoDaily ? 1 : inf.conf, est_missing: planned <= 0 && bucket === 'unknown',
    evidence: inf.evidence, reason: autoDaily ? '这条日常当天没记录，按没做算（点一下可改判）' : inf.reason };
}

function unplannedItem(log: LogEntryRow, task: TaskRow | undefined): DiffItem {
  const mins = logMinutes(log);
  const top = aspectTop(task?.aspect ?? null);
  return {
    plan_slot_id: null, task_id: log.task_id, title: task?.title ?? log.note ?? '没写是什么的一段',
    bucket: 'unplanned', planned_min: 0, actual_min: mins, delta_min: -mins,
    confidence: 1, outcome: 'done', log_ids: [log.id], aspect_top: top, match_step: null,
    work: !(top && NON_WORK_ASPECTS.includes(top)) && !NON_WORK_KINDS.includes(log.kind),
    evidence: [{ signal: 'no_plan', strength: 'strong', value: 1, note: '这条实录没有对应的计划块' }],
    reason: log.note ? '计划外：' + log.note : '计划外发生',
  };
}

function emptyBucketRecord(): Record<Bucket, number> {
  return ALL_BUCKETS.reduce((acc, b) => ({ ...acc, [b]: 0 }), {} as Record<Bucket, number>);
}

/** 结算条与「合计校验」都用它取值：结果三桶按实录算，欠账与噪声按计划算（没做的事没有实录） */
function bucketMinutes(it: DiffItem): number {
  return ['done', 'overrun', 'early', 'partial', 'unplanned'].includes(it.bucket) ? it.actual_min : it.planned_min;
}

const isWorkItem = (it: DiffItem): boolean => it.work;

/**
 * 口径注释（11-26 按用户口径重定：完成度按件，不按分钟）：
 * - **score = 做成件数 ÷ 排了件数**（work 类、扣掉「不计入」）。一件事做没做成和它多长没关系，
 *   拿分钟当完成度会让「打卡 10 分钟」几乎不计分、「复习 5 小时」压垮整周。
 * - `adherence`（分钟比）留着只服务估时与时间构成：S4、时间轴、桶账。它不再进 score。
 * - `record_trust` 同样按件：已判定的件 ÷ 自己排的件。闸门 0 问「这天结没结账」，长短不该影响它。
 *   §9 那条验收（5 件 unknown 判掉 3 件含 1 件不计入必须出分）在这个口径下：3/8=0.375 → 6/8=0.75 ✓。
 * - adherence 的分子只认**实录时长**，`done_inferred` 不进（N5）；分母是扣掉 excluded 的 planned_min。
 */
export const TRUST_GATE = 0.6;

export function completionRate(planned: number, done: number, trust: number | null, hasEvidence: boolean): number | null {
  return planned > 0 && hasEvidence && (trust ?? 0) >= TRUST_GATE ? Math.min(1, done / planned) : null;
}

function dayMetrics(
  items: DiffItem[], unplanned: DiffItem[],
  baselineSlots: PlanSlotRow[], baselineLogs: LogEntryRow[], allLogs: LogEntryRow[],
  routineSlotIds: Set<string>,
): DayMetrics {
  const minutes_by_bucket = emptyBucketRecord();
  const cnt_by_bucket = emptyBucketRecord();
  for (const it of [...items, ...unplanned]) {
    minutes_by_bucket[it.bucket] += bucketMinutes(it);
    cnt_by_bucket[it.bucket] += 1;
  }
  const plannedGross = items.reduce((s, i) => s + i.planned_min, 0);
  const excluded = items.filter(i => i.bucket === 'excluded');
  const excludedMin = excluded.reduce((s, i) => s + i.planned_min, 0);
  const inDenominator = items.filter(i => i.bucket !== 'excluded' && i.bucket !== 'shifted');
  const plannedNet = inDenominator.reduce((s, i) => s + i.planned_min, 0);

  const doneMin = inDenominator.filter(i => i.outcome === 'done').reduce((s, i) => s + i.actual_min, 0);
  const inferredMin = inDenominator.filter(i => i.outcome === 'done_inferred').reduce((s, i) => s + i.actual_min, 0);
  // 已落定的时长：判过（做/没做/放弃）或推定完成的都算，含「不计入」——用户裁定过就是落定了
  // 分子只按计划时长计：实际做了 1 分钟也代表这格 90 分钟已被裁定，用实录当分子会把「结账了没」测成「做完没」
  const confirmedMin = items.filter(i => i.bucket !== 'unknown').reduce((s, i) => s + i.planned_min, 0);
  // 闸门 0 的分子分母都只看「用户自己排的事」。自主日常漏记是「没做」的信号，
  // 把它算进"还没结账"会让整周可信度掉到 0.33、四条结论一起沉默（11-24 :5190 实测）。
  const mine = (i: DiffItem) => !routineSlotIds.has(i.plan_slot_id ?? '');
  const unplannedMin = unplanned.reduce((s, i) => s + i.actual_min, 0);
  const actualMin = allLogs.reduce((s, l) => s + logMinutes(l), 0);
  const baselineActual = baselineLogs.reduce((s, l) => s + logMinutes(l), 0);

  const work = inDenominator.filter(isWorkItem);
  // 有分钟基准的那批才配进「率」：没定时长的事没有分母，把它的实录分钟塞进分子就是凭空地把完成率抬高
  const timed = work.filter(i => i.planned_min > 0);
  const timeless = work.filter(i => i.planned_min <= 0);
  const plannedWorkNet = timed.reduce((s, i) => s + i.planned_min, 0);
  const basisActualMin = timed.reduce((s, i) => s + i.actual_min, 0);
  const actualWorkMin = items.filter(i => i.work && i.bucket !== 'excluded').reduce((s, i) => s + i.actual_min, 0);
  const doneWorkMin = timed.filter(i => i.outcome === 'done').reduce((s, i) => s + i.actual_min, 0);
  // 完成度的分母 = 自己排的 + 自主日常里进账的那批（work）；可信度另有一个更窄的分母，见 own
  const itemPlanned = work.length;
  const itemDone = work.filter(i => i.bucket === 'done' || i.bucket === 'overrun' || i.bucket === 'early').length;
  // 闸门 0 只看「你自己排的事结完账没有」：不含底图、也不剔掉生活类——
  // 「不计入」是一次裁定，判了就算结账，从分母里也扣掉会让判完反而更不达标（§9 那条验收）。
  const own = items.filter(i => mine(i) && i.bucket !== 'shifted');
  const ownJudged = own.filter(i => i.bucket !== 'unknown').length;
  const hasEvidence = actualMin > 0 || own.some(i =>
    (i.bucket === 'done' || i.bucket === 'missed' || i.bucket === 'partial') && i.evidence.some(e => e.signal === 'explicit_confirm'));

  const r = (a: number, b: number): number | null => (b > 0 ? a / b : null);
  const itemRate = r(itemDone, itemPlanned);
  // 这里**不封顶**：窗口口径靠 Σ(adherence×planned_work) 还原出 Σ分子/Σ分母，日子截一刀，周就再也加不回去了。
  const adherence = r(doneWorkMin, plannedWorkNet);
  // 可信度也按件：分钟那把尺子问的是「结了多少时间的账」，可人记得是「哪几件还没判」——长短不该影响它
  const recordTrust = r(ownJudged, own.length);
  const realism = plannedWorkNet > 0 && basisActualMin > 0
    ? Math.min(plannedWorkNet, basisActualMin) / Math.max(plannedWorkNet, basisActualMin)
    : null;
  // 意外率的分母是「这一天真正在发生的非底图时间」，把上课通勤刨掉，否则永远是个没意义的常数
  const interruption = r(unplannedMin, actualMin - baselineActual);
  let scoreGate: DayMetrics['score_gate'] = 'ok';
  if (itemPlanned <= 0) scoreGate = 'no_plan';
  else if (!hasEvidence) scoreGate = 'no_record';
  else if ((recordTrust ?? 0) < TRUST_GATE) scoreGate = 'low_trust';
  // 完成度 = 做成的件 ÷ 排了的件（用户 11-26：「有的事就是长有的事就是短」，拿分钟当完成度不合理）。
  // 排 30 分钟做了 2 小时那件照样算做成——超出多少由「超时」桶与 S4 估时那块说，不从这里扣分。
  const eligibleRate = completionRate(itemPlanned, itemDone, recordTrust, hasEvidence);
  const score = eligibleRate == null ? null : Math.round(100 * eligibleRate);

  return {
    planned_min: plannedNet, planned_gross_min: plannedGross, planned_work_min: plannedWorkNet,
    actual_min: actualMin, actual_work_min: actualWorkMin,
    baseline_min: baselineSlots.reduce((s, i) => s + planMinutes(i), 0),
    done_min: doneMin, inferred_min: inferredMin, confirmed_min: confirmedMin,
    missed_min: minutes_by_bucket.missed,
    unknown_min: minutes_by_bucket.unknown, unplanned_min: unplannedMin,
    excluded_min: excludedMin, excluded_cnt: excluded.length,
    done_cnt: cnt_by_bucket.done + cnt_by_bucket.overrun + cnt_by_bucket.early,
    missed_cnt: cnt_by_bucket.missed,
    unknown_cnt: cnt_by_bucket.unknown, shift_cnt: cnt_by_bucket.shifted, planned_cnt: items.length,
    adherence, record_trust: recordTrust, realism, interruption, score, score_gate: scoreGate,
    item_rate: itemRate,
    item_planned_cnt: itemPlanned, item_done_cnt: itemDone,
    item_own_cnt: own.length, item_settled_cnt: ownJudged,
    timeless_cnt: timeless.length, timeless_min: timeless.reduce((s, i) => s + i.actual_min, 0),
    minutes_by_bucket, cnt_by_bucket,
  };
}

/** 没有 forget_rate 数据时的先验：按「五分之一的事是做了没记」起步，之后由 outcome_prior 取代 */
const DEFAULT_FORGET = 0.2;

export function reconcileDay(input: ReconcileInput): ReconcileResult {
  const tasks = new Map(input.tasks.map(t => [t.id, t]));
  const taskOf = (id: string | null) => (id ? tasks.get(id) : undefined);
  const ruledBy = new Map((input.outcomes ?? []).map(o => [o.plan_slot_id, o]));

  const cats = input.routineCats ?? {};
  const baselineSlots = input.slots.filter(s => isBaselineSlot(s, cats));
  const planSlots = input.slots.filter(s => !isBaselineSlot(s, cats));
  const baselineLogs = input.logs.filter(l => isBaselineLog(l, cats));
  const freeLogs = input.logs.filter(l => !isBaselineLog(l, cats));
  const median = input.medianLogCnt ?? 0;
  const lowDensity = median > 0 && input.logs.length < median * DENSITY_FLOOR;

  const shiftedSlots = new Map((input.laterSlots ?? []).flatMap(slot => slot.shifted_from_id && slot.date > input.date
    ? [[slot.shifted_from_id, slot.date] as const] : []));
  for (const slot of planSlots) {
    if (slot.shifted_to_date) shiftedSlots.set(slot.id, slot.shifted_to_date);
  }
  // 原排期保留能对上事务或标题的实录，腾出的时段由当天的有效计划优先匹配。
  const active = planSlots.filter(slot => !shiftedSlots.has(slot.id));
  const moved = planSlots.filter(slot => shiftedSlots.has(slot.id));
  const { bySlot, restLogs } = matchDay([...active, ...moved], freeLogs, taskOf, shiftedSlots);
  const deadlineReceipts = new Map<string, { id: string; rank: number; start: string }>();
  for (const slot of active) {
    const task = taskOf(slot.task_id);
    if (!task || (task.deadline_completed_ledger ?? task.deadline_completed_on ?? task.finished_book) !== slot.date) continue;
    const ruled = ruledBy.get(slot.id);
    const explicit = ruled?.decided_by === 'user' && ruled.state !== 'unknown';
    const rank = explicit ? (ruled.state === 'done' || ruled.state === 'done_inferred' ? 2 : -1) : bySlot.get(slot.id)?.conf ?? 0;
    const start = slot.start_time ?? '99:99';
    const previous = deadlineReceipts.get(task.id);
    if (rank >= 0 && (!previous || rank > previous.rank || rank === previous.rank && start < previous.start)) {
      deadlineReceipts.set(task.id, { id: slot.id, rank, start });
    }
  }
  const items = planSlots.map(slot => classifyPlan(slot, bySlot.get(slot.id), taskOf(slot.task_id), ruledBy.get(slot.id), {
    date: input.date,
    task: taskOf(slot.task_id),
    coverLogs: input.logs,
    laterLogs: input.laterLogs ?? [],
    forget: input.forgetRate ?? DEFAULT_FORGET,
    lowDensity,
    logCnt: input.logs.length,
    medianLogCnt: median,
  }, shiftedSlots.get(slot.id), input.deferRoutineMisses, deadlineReceipts.get(slot.task_id ?? '')?.id === slot.id, input.archived));
  const unplanned = restLogs.map(log => unplannedItem(log, taskOf(log.task_id)));
  const metrics = dayMetrics(items, unplanned, baselineSlots, baselineLogs, input.logs,
    new Set(planSlots.filter(s => s.source === 'routine').map(s => s.id)));
  return { date: input.date, items, unplanned, metrics, narrative: dailyNarrative(metrics, items, unplanned) };
}

/** §9「桶账对得上」的可执行版本：文档那句「7 桶之和 = 实录 + 计划外 − 未确认」写成四条守恒式，全部必须为 0。 */
export interface AccountCheck {
  /** 每条实录恰好落进一个桶（含底图自动成实），不多算不漏算 */
  actualDelta: number;
  /** 每个计划块恰好落进一个桶 */
  plannedDelta: number;
  /** unplanned_json 与「计划外」桶同源，防两套口径分叉（文档点名的风险） */
  unplannedDelta: number;
  /** excluded_min 与桶内 excluded 之和一致 */
  excludedDelta: number;
}

export function verifyAccounts(res: ReconcileResult, input: ReconcileInput): AccountCheck {
  const cats = input.routineCats ?? {};
  const bucketActual = res.items.reduce((s, i) => s + i.actual_min, 0)
    + res.unplanned.reduce((s, i) => s + i.actual_min, 0)
    + input.logs.filter(l => isBaselineLog(l, cats)).reduce((s, l) => s + logMinutes(l), 0);
  const bucketPlanned = res.items.reduce((s, i) => s + i.planned_min, 0);
  return {
    actualDelta: input.logs.reduce((s, l) => s + logMinutes(l), 0) - bucketActual,
    plannedDelta: input.slots.filter(s => !isBaselineSlot(s, cats)).reduce((s, i) => s + planMinutes(i), 0) - bucketPlanned,
    unplannedDelta: res.unplanned.reduce((s, i) => s + i.actual_min, 0) - res.metrics.unplanned_min,
    excludedDelta: res.items.filter(i => i.bucket === 'excluded').reduce((s, i) => s + i.planned_min, 0) - res.metrics.excluded_min,
  };
}

/** 日报叙述的模板版（PRD §4.5，不依赖模型）：先说做成了几件，再说时间去哪了 */
export function dailyNarrative(m: DayMetrics, items: DiffItem[], unplanned: DiffItem[]): string {
  if (m.score_gate === 'no_plan' && !m.shift_cnt) return '今天没排事，记到的是纯粹的实际投入 ' + formatDuration(m.actual_min) + '。';
  if (m.score_gate === 'no_record') return '今天完全没记录——不给你打 0 分，先排一件事再回来。';
  const first = (bucket: Bucket, n: number) => items.filter(i => i.bucket === bucket).slice(0, n).map(i => i.title).join('、');
  const parts: string[] = m.item_planned_cnt ? ['做成 ' + m.item_done_cnt + '/' + m.item_planned_cnt + ' 件'] : [];
  parts.push('计划 ' + formatDuration(m.planned_min) + '，计划内实际投入 ' + formatDuration(m.actual_work_min));
  if (m.shift_cnt) parts.push(m.shift_cnt + ' 件顺延（' + first('shifted', 2) + '）');
  if (m.cnt_by_bucket.partial) parts.push(m.cnt_by_bucket.partial + ' 件没做完（' + first('partial', 2) + '）');
  if (m.cnt_by_bucket.missed) parts.push(m.cnt_by_bucket.missed + ' 件没开始（' + first('missed', 2) + '）');
  if (m.unknown_cnt) parts.push(m.unknown_cnt + ' 件没确认做没做');
  if (unplanned.length) parts.push('另有 ' + formatDuration(m.unplanned_min) + ' 计划外');
  if (m.excluded_cnt) parts.push(m.excluded_cnt + ' 件你判定不计入，已从分母扣除');
  return parts.join('，') + '。';
}
