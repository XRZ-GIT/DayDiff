
// L1 规则层（analytics §1.1 六道闸门 + §3 判据表）：结论在这里产生，模型不参与判定。
// 纯函数——输入是窗口聚合出来的桶与切片，输出候选结论；落库、去重、追问预算在 src/db/insight.ts。
import type { Scope, TaskState } from '../types';
import { TRUST_GATE } from './reconcile';
import { diffDays, formatDuration, round } from './date';
import { median } from './normalize';

export const G = {
  /** 闸门 0：低于这个记录可信度，S1/S2/S4 一律闭嘴（和对账内核同一把尺子，别两处各写一个数） */
  trust: TRUST_GATE,
  /** 闸门 2：切片样本量。§3 的 n_aspect>=5 比闸门 2 的单格 n>=3 更严，取严的那个 */
  sliceN: 5,
  /** 闸门 5：显著性——完成率差 ≥12pp、比值偏离 ≥1.3 / ≤0.75 */
  gapPP: 12,
  highRatio: 1.3,
  lowRatio: 0.75,
  /** 闸门 6：headline 硬上限 */
  headMax: 25,
  /** S3：actual ≤ planned×1.2 才算「没拖泥带水」 */
  okRatio: 1.2,
};

/** 闸门 6 的术语黑名单，analytics §1.1 原文列举，headline 与 UI 都不许出现 */
export const JARGON = ['adherence', '中位比值', '分桶', '置信区间', '鲁棒', '归一化', '指纹'];

/**
 * 闸门 4「有承接动作」的白名单：每个 id 必须在 UI 上真有一个按钮（#8 建页时按这张表对齐），
 * 找不到对应按钮的动作要从这里删掉——留着一个点不了的按钮比没有更糟。
 */
export const ACTIONS: Record<string, string> = {
  'settle.day': '去结账',
  'ask.unknown': '判一下',
  'task.split': '拆小',
  'task.drop': '放弃',
  'task.someday': '改天再做',
  'task.tomorrow': '挪到明天空隙',
  'task.list_aspect': '看这类事务',
  'task.to_routine': '设为周期日常',
  'estimate.calib': '按实测时长排',
  'timer.one': '只记一件事',
};

/** 数据不足即沉默（analytics §10）：窗口里「有记录的天数」达不到这个门槛，任何探测器都不开口 */
export const MIN_DAYS: Record<Scope, number> = { day: 1, week: 3, month: 14, year: 90 };

export interface WindowStat {
  planned_min: number; done_min: number; missed_min: number; unknown_min: number;
  excluded_min: number; excluded_cnt: number; unplanned_min: number;
  planned_cnt: number; done_cnt: number; missed_cnt: number; unknown_cnt: number; shift_cnt: number;
  /** 件数口径（只算自己排的、进分母的那些）与「没时间基准」的那几件：没时长的事只能按件说（用户 11-26） */
  item_planned_cnt: number; item_done_cnt: number; item_own_cnt: number; item_settled_cnt: number; item_rate: number | null;
  /** 计划外有几件：报告顶环按件说时需要它 */
  unplanned_cnt: number;
  timeless_cnt: number; timeless_min: number;
  adherence: number | null; record_trust: number | null;
  /** 窗口内有实录的天数 / 窗口总天数：S5 的覆盖率，也是「数据不足即沉默」的依据 */
  days_with_log: number; days: number;
  /** 仍未确认的计划块 id：闸门 0 那句替代话的证据 */
  unknown_ids: string[];
}

/** 窗口内按事务聚合（S2/S3/S4 的判定单位） */
export interface TaskWindow {
  task_id: string; title: string; state: TaskState; aspect_top: string | null;
  planned_cnt: number; done_cnt: number; missed_cnt: number; unknown_cnt: number; shift_cnt: number;
  planned_min: number; done_min: number;
  first_date: string; last_date: string; last_done_date: string | null;
  /** 每个计划块的 actual/planned，S4 取中位；没预估或没实录的不进这个数组 */
  ratios: number[];
  /** 证据 id：点开结论要能看到具体是哪几天的哪块计划（闸门 1「数据自证」＋§7.1 不许编证据） */
  planned_ids: string[]; missed_ids: string[]; done_ids: string[];
}

/** 窗口内按方面聚合（S1/S4 的切片）；label 由 db 层从 aspect 表取，取不到就退回 id */
export interface AspectWindow {
  aspect: string; label: string; planned_min: number; done_min: number; missed_min: number;
  /** 这一类排了几件、做成几件：S1 的判据从分钟比换成件数比（11-26 用户口径） */
  planned_cnt: number; done_cnt: number;
  n: number; unclassified_min: number; ratios: number[]; ids: string[];
}

export interface DetectInput {
  scope: Scope; window_start: string; window_end: string;
  stat: WindowStat;
  tasks: TaskWindow[];
  aspects: AspectWindow[];
  /** 按日期的 log_cnt，S5 的 3 日移动均线用它；短于 4 天则 S5 不可判 */
  log_cnt_by_day: number[];
  /** detector 登记表：enabled=0 不跑，silenced_until（S5 的静默）也在这里 */
  enabled?: Record<string, 0 | 1>;
  silenced_until?: Record<string, string | null>;
}

export interface InsightCandidate {
  rule_id: string; scope: Scope;
  window_start: string; window_end: string;
  verdict: string; severity: 'info' | 'good' | 'warn';
  headline: string; reason: string; action_id: string;
  metrics: Record<string, number | string | null>;
  /** 证据 = 库里行的 id 集合（analytics §7.1：LLM 不许编证据，点开 10 秒能判断对错） */
  evidence_ids: string[];
  gate_fail: string | null;
}

/** 没开口的原因也要交出去：报告页要如实写「样本还不够」，不能留白让人以为坏了 */
export interface DetectOutput {
  insights: InsightCandidate[];
  /** 闸门 0 拦住 S1/S2/S4 时的那句替代话 */
  gate0: InsightCandidate | null;
  silent: { rule_id: string; why: string }[];
}

const pct = (v: number) => String(Math.round(v * 100));
const r3 = (v: number | null | undefined) => (v == null ? null : round(v, 3));

/** headline 里事务名要腾出字数预算，超长的截到预算内（闸门 6 是硬拒，不是截了就算过） */
function clip(title: string, budget: number): string {
  if (title.length <= budget) return title;             // 装得下就原样印，事务名不该被改写
  const t = title.replace(/\s+/g, '');
  return t.length <= budget ? t : t.slice(0, Math.max(1, budget - 1)) + '…';
}

/** 事务名进 headline 要留出前后书名号：预算算错 1 个字，闸门 6 会把整条结论拒掉 */
const quote = (title: string, tail: string) => '「' + clip(title, G.headMax - tail.length - 1) + tail;

/** 闸门 6 的代码化（analytics §7 末）：超长／带术语／没数字／动作不在白名单 → 拒收 */
export function gateSix(headline: string, actionId: string): string | null {
  if (headline.length > G.headMax) return 'too_long';
  if (!/\d/.test(headline)) return 'no_number';
  for (const w of JARGON) if (headline.includes(w)) return 'jargon:' + w;
  if (!ACTIONS[actionId]) return 'no_action:' + actionId;
  return null;
}

const clipWindow = (input: DetectInput) =>
  (input.scope === 'day' ? '今天' : input.scope === 'week' ? '本周' : input.scope === 'month' ? '本月' : '今年');

interface CandInit {
  rule_id: string; verdict: string; severity: 'info' | 'good' | 'warn';
  headline: string; reason: string; action_id: string;
  metrics: Record<string, number | string | null>; evidence_ids: string[];
}

function cand(input: DetectInput, c: CandInit): InsightCandidate {
  return {
    rule_id: c.rule_id, scope: input.scope, window_start: input.window_start, window_end: input.window_end,
    verdict: c.verdict, severity: c.severity,
    headline: c.headline, reason: c.reason, action_id: c.action_id,
    metrics: c.metrics, evidence_ids: c.evidence_ids,
    gate_fail: gateSix(c.headline, c.action_id),
  };
}

// ── S0：不是 detector，是 L0 直读（analytics §3 S0「它不是 detector」）────────────────
// 但「没确认」必须出现在总览第一行：既是 S1-S5 的准入条件，也告诉用户分母干不干净。
export interface S0Summary {
  /** 大数字：完成率；数据不够时是 null，UI 显示「再记 3 天，我才敢说话」 */
  big: string | null;
  line: string;
  cold: boolean;
  fields: { planned_min: number; done_min: number; unknown_min: number; excluded_min: number; excluded_cnt: number };
}

export function s0Summary(input: DetectInput): S0Summary {
  const s = input.stat, w = clipWindow(input);
  const daysOk = s.days_with_log >= (MIN_DAYS[input.scope] ?? 1);
  if (!daysOk) {
    const need = Math.max(1, (MIN_DAYS[input.scope] ?? 1) - s.days_with_log);
    return {
      big: null, cold: true,
      line: '再记 ' + need + ' 天，我才敢说话。',
      fields: { planned_min: s.planned_min, done_min: s.done_min, unknown_min: s.unknown_min, excluded_min: s.excluded_min, excluded_cnt: s.excluded_cnt },
    };
  }
  // 大数字是「做成几件 ÷ 排了几件」：事情长短不该影响完成度（用户 11-26），分钟只做补充说明
  const ir = s.item_rate == null ? null : pct(s.item_rate);
  const head = w + '排 ' + s.item_planned_cnt + ' 件，做成 ' + s.item_done_cnt + ' 件';
  const rate = ir == null ? '' : '（' + ir + '%）';
  const mins = s.planned_min > 0 || s.done_min > 0
    ? '；时间上排了 ' + formatDuration(s.planned_min) + '、记到 ' + formatDuration(s.done_min + s.unplanned_min)
    : '';
  const unkn = s.unknown_cnt > 0 ? '；另有 ' + s.unknown_cnt + ' 件没确认做没做' : '';
  const excl = s.excluded_cnt > 0 ? '；' + s.excluded_cnt + ' 件你判定不计入，已从分母扣除' : '';
  const timeless = s.timeless_cnt > 0 ? '；其中 ' + s.timeless_cnt + ' 件没定时长' : '';
  return {
    big: ir == null ? null : ir + '%',
    line: s.item_planned_cnt > 0
      ? head + rate + mins + unkn + excl + timeless
      : w + '没有排过的事，只记了 ' + formatDuration(s.done_min + s.unplanned_min) + ' 实际发生的',
    cold: false,
    fields: { planned_min: s.planned_min, done_min: s.done_min, unknown_min: s.unknown_min, excluded_min: s.excluded_min, excluded_cnt: s.excluded_cnt },
  };
}

/** 闸门 0 的替代话：拦下 S1/S2/S4 时产品唯一能说的结论 */
function gate0Insight(input: DetectInput): InsightCandidate {
  const s = input.stat;
  const n = s.unknown_cnt;
  const headline = clipWindow(input) + '有 ' + n + ' 件没确认，先结个账';
  return {
    rule_id: 'G0', scope: input.scope, window_start: input.window_start, window_end: input.window_end,
    verdict: 'record_untrusted', severity: 'info',
    headline,
    reason: '「没有记录」有两种相反的原因：做完了忘了记，和压根没做。这两者在库里长得一模一样，'
      + '所以我还没资格说你在哪些方面不足、哪些事老完不成。判完这 ' + n + ' 件，记录可信度到 '
      + pct(G.trust) + '% 以上，那些结论才会出现。',
    action_id: 'settle.day',
    metrics: { record_trust: r3(s.record_trust), unknown_cnt: n, unknown_min: s.unknown_min },
    evidence_ids: s.unknown_ids.slice(0, 12),
    gate_fail: null,
  };
}


// ── S2 老完不成 ────────────────────────────────────────────────────────────────
// 判据在 v0.2 收紧过（analytics §3 S2）：done_cnt=0 就上榜会把「做完了忘了记」骂成拖延。
// 现在要求至少 2 次有反向证据，且沉默不许超过 1 次——S2 宁可空着，不能冤枉事。
function detectS2(input: DetectInput): InsightCandidate[] {
  const hit = input.tasks
    .filter(t => t.planned_cnt >= 3 && t.done_cnt === 0 && t.missed_cnt >= 2 && t.unknown_cnt <= 1 && t.state !== 'dropped')
    .sort((a, b) => b.missed_cnt - a.missed_cnt || b.planned_cnt - a.planned_cnt)
    .slice(0, 3);
  return hit.map(t => {
    const tail = '」排了 ' + t.planned_cnt + ' 次，' + t.missed_cnt + ' 次没做成';
    return cand(input, {
      rule_id: 'S2', verdict: 'task_stalled', severity: 'warn',
      headline: quote(t.title, tail),
      reason: '这件事在' + clipWindow(input) + '排了 ' + t.planned_cnt + ' 次，其中 ' + t.missed_cnt + ' 次有反向证据'
        + '（时段被别的事占了、或后来又排了一遍同一件事），不是「你忘了记」。'
        + '排了又不动手通常是它太大：拆到一次能做完的大小，或者直接放弃——放弃也是结论，一直挂着才是问题。',
      action_id: 'task.split',
      metrics: { task_id: t.task_id, planned_cnt: t.planned_cnt, missed_cnt: t.missed_cnt, missed_min: t.planned_min },
      evidence_ids: t.missed_ids,
    });
  });
}

// ── S3 能顺利完成（正面清单，必做）─────────────────────────────────────────────
// 只报坏消息的提醒工具会被卸载。判据必须严格否则显得假：没推过、没大幅超时、1 个窗口内完成。
function detectS3(input: DetectInput): InsightCandidate[] {
  const span = diffDays(input.window_start, input.window_end) + 1;
  const hit = input.tasks
    .filter(t => {
      if (t.done_cnt < 2 || t.shift_cnt !== 0) return false;
      if (!t.last_done_date) return false;
      if (diffDays(t.first_date, t.last_done_date) + 1 > span) return false;   // 首次计划后 1 个窗口内完成
      const m = median(t.ratios);
      return m != null && m <= G.okRatio;                                       // 用中位数判「没拖泥带水」，单块超时不牵连整体
    })
    .sort((a, b) => b.done_cnt - a.done_cnt)
    .slice(0, 3);
  return hit.map(t => {
    const tail = '」' + t.done_cnt + ' 次都按时做完了';
    return cand(input, {
      rule_id: 'S3', verdict: 'task_reliable', severity: 'good',
      headline: quote(t.title, tail),
      reason: '「' + t.title + '」在这段' + clipWindow(input) + '里做了 ' + t.done_cnt + ' 次，一次没推过，'
        + '实际时长也没超预估的两成。这种事可以设成周期日常——不用每天重新决定要不要做，'
        + '也能拿它校准同类事务的估时。',
      action_id: 'task.to_routine',
      metrics: { task_id: t.task_id, done_cnt: t.done_cnt, done_min: t.done_min, ratio_median: r3(median(t.ratios)) },
      evidence_ids: t.done_ids,
    });
  });
}

// ── S1 短板方面 ───────────────────────────────────────────────────────────────
// aspect 来自 L-1 归一，未归类（__none__）那条不参与判定，但必须说「其中 N 条没认出来」——
// 把没认出来的当成 0，就是在用数据的缺口当用户的缺点。
function detectS1(input: DetectInput): InsightCandidate[] {
  // 整体基准也按件：短板要说的是「这类事排了老做不成」，不是「这类事花的时间没对上」
  const overall = input.stat.item_rate;
  if (overall == null) return [];
  const none = input.aspects.find(a => a.aspect === '__none__');
  const pool = input.aspects
    .filter(a => a.aspect !== '__none__' && a.n >= G.sliceN && a.planned_cnt > 0)
    .map(aw => ({ aw, ad: aw.done_cnt / aw.planned_cnt }))
    .sort((x, y) => x.ad - y.ad);
  const worst = pool.filter(x => x.ad < 0.6 && overall - x.ad >= G.gapPP / 100).slice(0, 2);
  return worst.map((x, k) => {
    const gap = Math.round((overall - x.ad) * 100);
    const tail = '做成了 ' + x.aw.done_cnt + '/' + x.aw.planned_cnt + ' 件，比整体低 ' + gap + ' 个百分点';
    const unknownNote = none && none.n > 0 ? '另外有 ' + none.n + ' 条我没认出来是哪方面的，它们没参与这个判断。' : '';
    return cand(input, {
      rule_id: 'S1', verdict: 'aspect_weak', severity: 'warn',
      headline: clip(x.aw.label, G.headMax - tail.length) + tail,
      reason: (k === 0 ? '这是' + clipWindow(input) + '最弱的一块：' : '次弱的一块：')
        + x.aw.label + ' 排了 ' + x.aw.planned_cnt + ' 件做成 ' + x.aw.done_cnt + ' 件（合计 ' + formatDuration(x.aw.planned_min) + '）'
        + '，比整体低 ' + gap + ' 个百分点。' + unknownNote
        + '先确认这类事务是不是排得太多——把这周的量降三成，比多排一晚更容易做完。',
      action_id: 'task.list_aspect',
      metrics: { aspect: x.aw.aspect, adherence: r3(x.ad), gap_pp: gap, planned_cnt: x.aw.planned_cnt, done_cnt: x.aw.done_cnt, planned_min: x.aw.planned_min, done_min: x.aw.done_min, n: x.aw.n, unclassified_cnt: none?.n ?? 0 },
      evidence_ids: x.aw.ids,
    });
  });
}

// ── S4 估时偏差 ───────────────────────────────────────────────────────────────
// 锚在 40 分钟这个具体数字上说人话（analytics §3 S4 原文），但库里给的是比值：
// ratio×40 再取 5min 精度，就是「你说 40 分钟的事，平均做了 X 分钟」。
function detectS4(input: DetectInput): InsightCandidate[] {
  const rows = [
    ...input.tasks
      .filter(t => t.ratios.length >= G.sliceN)
      .map(t => ({ key: t.task_id, label: t.title, kind: 'task' as const, r: median(t.ratios)!, n: t.ratios.length, ids: t.planned_ids })),
    ...input.aspects
      .filter(a => a.aspect !== '__none__' && a.ratios.length >= G.sliceN)
      .map(a => ({ key: a.aspect, label: a.label, kind: 'aspect' as const, r: median(a.ratios)!, n: a.ratios.length, ids: a.ids })),
  ];
  const off = rows
    .filter(x => x.r >= G.highRatio || x.r <= G.lowRatio)
    .sort((a, b) => Math.abs(b.r - 1) - Math.abs(a.r - 1))
    .slice(0, 1);
  return off.map(x => {
    const est = Math.max(5, Math.round((x.r * 40) / 5) * 5);
    const headline = '你说 40 分钟的事，平均做了 ' + est + ' 分钟';
    const dir = x.r > 1 ? '低估' : '高估';
    return cand(input, {
      rule_id: 'S4', verdict: x.r > 1 ? 'estimate_low' : 'estimate_high', severity: 'info',
      headline,
      reason: '「' + clip(x.label, 20) + '」这类事排了 ' + x.n + ' 次，实际时长除以预估的中位数是 ' + round(x.r, 2)
        + '，也就是' + dir + '了。未开始的计划统一按 ' + round(Math.round(x.r * 10) / 10, 1)
        + ' 倍来排，一次判断就能省掉后面的返工。',
      action_id: 'estimate.calib',
      metrics: { basis: x.kind, key: x.key, ratio: r3(x.r), n: x.n, anchor_min: 40, scaled_min: est },
      evidence_ids: x.ids,
    });
  });
}

// ── S5 断记预警（不指责，也不给建议以外的压力）────────────────────────────────
// 它唯一该做的事是把门槛降下来：暂停别的提醒、只留一键计时（analytics §3 S5，动作在 #7 提醒层落地）。
function detectS5(input: DetectInput): InsightCandidate[] {
  const series = input.log_cnt_by_day;
  if (series.length < 4) return [];
  const ma: number[] = [];
  for (let i = 2; i < series.length; i++) ma.push((series[i] + series[i - 1] + series[i - 2]) / 3);
  if (ma.length < 3) return [];
  const drops = ma[ma.length - 1] < ma[ma.length - 2] && ma[ma.length - 2] < ma[ma.length - 3];
  const coverage = input.stat.days > 0 ? input.stat.days_with_log / input.stat.days : 1;
  if (!drops || coverage > 0.5) return [];
  const cov = pct(coverage);
  const headline = '连 2 天记得更少，只记 1 件事就行';
  return [cand(input, {
    rule_id: 'S5', verdict: 'logging_dropout', severity: 'info',
    headline,
    reason: '记录的天数掉到 ' + cov + '%，连续 2 天在往下走。这不是你的问题，是要求太多：'
      + '接下来只留一个一键计时，别的提醒我先按住，等你连着两天有记录再恢复。'
      + '今晚挑一件事记下来就够了。',
    action_id: 'timer.one',
    metrics: { coverage: r3(coverage), days_with_log: input.stat.days_with_log, days: input.stat.days, ma_last: r3(ma[ma.length - 1]), ma_first: r3(ma[ma.length - 3]) },
    evidence_ids: series.map((_, i) => 'day_' + i + ':' + series[i]),
  })];
}

/** 登记表里的开关：enabled=0 不跑；silenced_until 还没过窗口起点也不跑 */
function skipReason(input: DetectInput, id: string): string | null {
  if (input.enabled && input.enabled[id] === 0) return 'off';
  const until = input.silenced_until?.[id];
  if (until && until >= input.window_start) return 'silenced';
  return null;
}

/** 六道闸门全过才入库；被拦下的每一条都留下 why，报告页要如实交代为什么这里没话 */
export function detectAll(input: DetectInput): DetectOutput {
  const s = input.stat;
  const daysOk = s.days_with_log >= (MIN_DAYS[input.scope] ?? 1);
  const blocked = s.record_trust != null && s.record_trust < G.trust && s.unknown_cnt > 0;
  const gate0 = blocked ? gate0Insight(input) : null;
  const silent: { rule_id: string; why: string }[] = [];
  const run = (id: string, fn: () => InsightCandidate[], needsTrust: boolean): InsightCandidate[] => {
    const off = skipReason(input, id);
    if (off) { silent.push({ rule_id: id, why: off }); return []; }
    if (!daysOk) { silent.push({ rule_id: id, why: 'few_days' }); return []; }
    if (needsTrust && gate0) { silent.push({ rule_id: id, why: 'gate0' }); return []; }
    const out = fn();
    const rejected = out.filter(c => c.gate_fail !== null);
    if (rejected.length) silent.push({ rule_id: id, why: 'gate6:' + rejected[0].gate_fail });
    const ok = out.filter(c => c.gate_fail === null);
    if (!ok.length && !rejected.length) silent.push({ rule_id: id, why: 'no_candidate' });
    return ok;
  };
  const insights = [
    ...run('S2', () => detectS2(input), true),
    ...run('S3', () => detectS3(input), false),
    ...run('S1', () => detectS1(input), true),
    ...run('S4', () => detectS4(input), true),
    ...run('S5', () => detectS5(input), false),
  ];
  return { insights, gate0, silent };
}
