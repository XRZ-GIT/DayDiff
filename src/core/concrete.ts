// M7 具象度评分（PRD §4.7 判据，0-100）：纯函数。
// 词表来自 kb（docs/kb/vague.json 的 universal_verbs + vague_terms），代码里不抄一份——
// 抄了就会和知识库分叉，而这一层的存在意义正是「说不清的事在进计划之前被挡住」。
//
// 11-24 改口径（用户：「很多事情并不会记录要干多久，如下午两点开会，实际上用户也不知道要开多久的会」）：
// 估时从第四个必要条件降成加分项。排期的前提只剩三件——做什么、做到哪算完、第一步是什么。
import { normalize } from './normalize';

export const CONCRETE = {
  /** <75 锁 vague，不能进今日计划（PRD §4.7） */
  gate: 75,
  /** <50 的催办要换成「先拆小」，不再照着原计划催（reminder.softenForVague） */
  soft: 50,
  /** 估时上限：超过就是该拆没拆（S4 与 task.split 共用这把尺子，不再参与能不能排期） */
  maxEstimate: 120,
  /** 三个必要维度各 30，估时另给 10 分：写了更准，不写也排得进去 */
  part: 30,
  estimateBonus: 10,
};

/** 缺口维度与 kb 的 gap_dimensions 同名，UI 只印短标签 */
export type Gap = 'verb' | 'object' | 'deliverable' | 'estimate' | 'first_step';

export const GAP_LABEL: Record<Gap, string> = {
  verb: '动作', object: '对象', deliverable: '交付物', estimate: '打算花多久', first_step: '第一步',
};

export const GAP_PROBE: Record<Gap, string> = {
  verb: '这件事开头那个动作是什么？',
  object: '动作做在哪个东西上？',
  deliverable: '做完的标志性产物是什么？',
  estimate: '今天打算花几分钟？',
  first_step: '现在打开就能做的第一步是什么？',
};

export interface ConcreteInput {
  title: string;
  deliverable?: string | null;
  first_step?: string | null;
  estimate_min?: number | null;
  /** kb universal_verbs.list */
  verbs: string[];
  /** 命中 vague_terms：missing 直接给出缺哪几维，concreteness_max 是补齐后的天花板 */
  vague?: { missing: string[]; concreteness_max: number } | null;
  /** L-1 查表结果：有 verb_class 说明标题落在已知动作里 */
  lexicon?: { verb_class: string | null; entity: string | null } | null;
}

export interface ConcreteResult {
  score: number;
  missing: Gap[];
  /** 逐条说明为什么这一维没拿到分，检查清单要用 */
  notes: Partial<Record<Gap, string>>;
  /** 被 vague_terms 的 concreteness_max 或「条件 1 没过」压过分 */
  capped: boolean;
  plannable: boolean;
  /** L-1 的模糊位：命中 vague_terms 或动作没说清（intake_rules ①②③） */
  is_vague: boolean;
  /** 估时写没写：清单上这一行是「加分项」，不是缺口（11-24 口径） */
  has_estimate: boolean;
}

const NO_OBJECT = /^(一下|一点|一些|点|个|下|事儿|事)$/;
/** 交付物要能判定「做完没做完」：有数量、有动词收尾、或列了清单 */
const DONE_DEF = /\d|[一二两三四五六七八九十](题|页|次|遍|份|段|章|个|条|小时|分钟|min)|写完|做完|改完|提交|上传|交|发|打印|签|通过|\+|、|和/;

const uniq = (xs: Gap[]) => [...new Set(xs)];

export function scoreConcrete(t: ConcreteInput): ConcreteResult {
  const missing: Gap[] = [];
  const notes: Partial<Record<Gap, string>> = {};
  const gap = (g: Gap, why: string) => { missing.push(g); notes[g] = why; };
  const miss = new Set(t.vague?.missing ?? []);

  // 三个必要维度各自判，条件 1 由「动词 + 宾语」共同决定
  const dims: Record<'verb' | 'deliverable' | 'first_step', boolean> = { verb: true, deliverable: true, first_step: true };
  const title = (t.title ?? '').trim();
  const bare = normalize(title);
  const lead = (t.verbs ?? []).filter(v => title.startsWith(v)).sort((a, b) => b.length - a.length)[0];
  if (miss.has('verb')) gap('verb', '知识库把这种说法标为没有动作');
  else if (miss.has('object')) gap('object', '有动作但没宾语');
  else if (lead && NO_OBJECT.test(title.slice(lead.length).trim())) gap('verb', '「' + lead + '」是万能动词，没说清做什么');
  else if (!title) gap('verb', '没有标题');
  else if (!t.lexicon?.verb_class && bare.length <= 4) gap('verb', '看着像名词堆砌，没有动作');
  dims.verb = !missing.includes('verb') && !missing.includes('object');

  // 条件 2：可交付物
  const del = (t.deliverable ?? '').trim();
  if (!del) gap('deliverable', '没写做完算哪个样子');
  else if (!DONE_DEF.test(del)) gap('deliverable', '交付物要含数量或完成定义');
  dims.deliverable = !missing.includes('deliverable');

  // 估时：加分项，不再是一道缺口。写得太长（>120）只说明该拆，不拦排期
  const est = t.estimate_min;
  const estOk = est != null && est > 0 && est <= CONCRETE.maxEstimate;
  if (est != null && est > CONCRETE.maxEstimate) notes.estimate = '预估 ' + est + ' 分钟超了 120，建议拆几段来做';

  // 条件 4：2 分钟起步动作
  const step = (t.first_step ?? '').trim();
  if (!step) gap('first_step', '没写现在就能做的第一步');
  else if (step.length > 30) gap('first_step', '第一步太长，不像是 2 分钟能开的头');
  dims.first_step = !missing.includes('first_step');

  const raw = Object.values(dims).filter(Boolean).length * CONCRETE.part + (estOk ? CONCRETE.estimateBonus : 0);
  // 条件 1 是「知道要做什么」的前提：它没过，补齐全场也只有 soft 分。
  // 三维各 30 ＋ 估时 10：漏掉任何一项必要维度都到不了 75，门槛仍然是「说清了才排得进」。
  const cap = Math.min(t.vague?.concreteness_max ?? 100, dims.verb ? 100 : CONCRETE.soft);
  const capped = cap < raw;
  const score = Math.max(0, Math.min(raw, cap));
  const isVague = !!t.vague || !dims.verb;
  return {
    score: Math.round(score), missing: uniq(missing), notes, capped,
    plannable: score >= CONCRETE.gate, is_vague: isVague, has_estimate: estOk,
  };
}

/**
 * 补齐清单（design ConcretenessRing）：三项必要条件 + 一项加分项。
 * 估时排最后并标成「可跳过」——它不再是门槛，就不能长得像门槛。
 */
export function checklist(r: ConcreteResult): { key: Gap; label: string; ok: boolean; hint: string; optional?: boolean }[] {
  const rows = (['verb', 'deliverable', 'first_step'] as Gap[]).map(k => ({
    key: k, label: GAP_LABEL[k], ok: !r.missing.includes(k), hint: r.notes[k] ?? GAP_PROBE[k], optional: false,
  }));
  return [...rows, {
    key: 'estimate', label: GAP_LABEL.estimate, ok: r.has_estimate, optional: true,
    hint: r.notes.estimate ?? '知道大概多久就写；开会这种本来就没准的，散了再记。',
  }];
}

/** <75 → 状态锁 vague：调用方拿这个决定能不能落 plan_slot（PRD §4.7） */
export const isPlannable = (score: number) => score >= CONCRETE.gate;

/** 拆小建议：把超上限的估切成几段（S4 与 task.split 动作共用一把尺子） */
export function splitPlan(est: number, partMin = 30): { n: number; each: number } {
  const n = Math.max(1, Math.ceil(Math.max(0, est) / partMin));
  return { n, each: Math.round(est / n) };
}
