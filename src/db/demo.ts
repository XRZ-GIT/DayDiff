// 演示种子：10 个月的真实作息（§9「种子数据即首屏」）
// 判据：第一屏要「看起来像真课表」——含单双周、5 天连续实录、1 个计划外黑洞、2 次同一件顺延、1 条模糊事务。
// 生成走确定性 LCG（同一版本永远同一份数据），且**复用 core/routine.ts 展开底图**：
// 种子与真机跑同一条展开路径，才不会造出「演示能过、真实数据崩」的假象。
import { dayCycleRrule, expandRange } from '../core/routine';
import { addDays, dayKeyFor, parseHM, rangeDates, toHM } from '../core/date';
import { asSlot, bulkPut, clearAll, ensureSettings, put, settingGet, settingSet, transact } from '../db/db';
import { settleDay } from './diff';
import type { LogEntryRow, OutcomeRow, PlanSlotRow, RoutineInstance, RoutineRow, TaskRow } from '../types';

export const DEMO_VERSION = 7;
const NOW = new Date('2026-11-24T14:30:00');
export const DEMO_TODAY = dayKeyFor(NOW);
export const DEMO_START = addDays(DEMO_TODAY, -300);
const ISO = '2026-03-02', IEO = '2026-07-10', ASF = '2026-09-01', AEF = '2027-01-15';
const ctx = { anchor_date: ISO, week_starts_on_monday: 1 as const };

/** 只钉钟点不划区间的示范格（anchor）：约了导师，几点散当场说不清——这根柱子按标题找，不按 id，因为 id 是生成出来的 */
const PIN_TITLE = '找导师聊科研方向';

/** 32 位 LCG：比 Math.random 可靠，取证的截图能逐字节复现 */
function lcg(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

let idSeq = 0;
const nid = (p: string) => p + '_' + (++idSeq).toString(36);

interface Spec {
  title: string; category: RoutineRow['category']; weekdays: number[]; parity?: RoutineRow['week_parity'];
  start: string; end: string; from: string; to: string | null; location: string;
  /** 块状日循环（练两天休一天）走 rrule，不走 weekdays；两者都给时 rrule 说话 */
  rrule?: string;
}

/** 春/秋两张课表：同一批课换时段换教室，用它检验「生效区间」在跨学期历史里是否正确切换 */
const SPRING: Spec[] = [
  { title: '高等数学 B', category: 'class', weekdays: [1, 3, 5], parity: 'odd', start: '08:30', end: '10:05', from: ISO, to: IEO, location: '三教 204' },
  { title: '数据结构', category: 'class', weekdays: [1, 4], start: '10:20', end: '12:00', from: ISO, to: IEO, location: '三教 116' },
  { title: '大学英语读写', category: 'class', weekdays: [2, 4], start: '14:00', end: '15:40', from: ISO, to: IEO, location: '外语楼 305' },
  { title: '数字电路实验', category: 'class', weekdays: [3], parity: 'even', start: '14:00', end: '17:00', from: ISO, to: IEO, location: '电工电子 A302' },
  { title: '体育（羽毛球）', category: 'class', weekdays: [5], start: '15:50', end: '17:30', from: ISO, to: IEO, location: '风雨馆' },
  { title: '晚自习', category: 'habit', weekdays: [1, 2, 3, 4], start: '19:00', end: '21:30', from: ISO, to: IEO, location: '五教 开放区' },
];
const FALL: Spec[] = [
  { title: '高等数学 B', category: 'class', weekdays: [1, 3, 5], parity: 'odd', start: '08:00', end: '09:40', from: ASF, to: AEF, location: '三教 101' },
  { title: '操作系统', category: 'class', weekdays: [2, 4], start: '10:00', end: '11:40', from: ASF, to: AEF, location: '五教 402' },
  { title: '概率论与数理统计', category: 'class', weekdays: [1, 4], start: '14:00', end: '15:40', from: ASF, to: AEF, location: '三教 216' },
  { title: '编译原理实验', category: 'class', weekdays: [3], parity: 'even', start: '14:00', end: '17:00', from: ASF, to: AEF, location: '计算中心 B503' },
  { title: '体育（游泳）', category: 'class', weekdays: [5], start: '16:00', end: '17:40', from: ASF, to: AEF, location: '游泳馆' },
  { title: '课题组组会', category: 'meeting', weekdays: [2], start: '19:00', end: '21:00', from: ASF, to: AEF, location: '信息楼 611' },
];
/** 与学期无关的日常底图 */
const LIFE: Spec[] = [
  { title: '通勤（宿舍→教学楼）', category: 'commute', weekdays: [1, 2, 3, 4, 5], start: '07:35', end: '08:00', from: DEMO_START, to: AEF, location: '步行 12min' },
  { title: '健身（跑步 5 公里）', category: 'habit', weekdays: [2, 4, 6], start: '18:00', end: '18:45', from: DEMO_START, to: AEF, location: '操场' },
  { title: '社团例会（机器人社）', category: 'meeting', weekdays: [6], start: '14:00', end: '16:00', from: '2026-03-07', to: '2026-11-30', location: '创新空间' },
  { title: '给家里打电话', category: 'habit', weekdays: [7], start: '21:00', end: '21:40', from: DEMO_START, to: AEF, location: '宿舍' },
  { title: '兼职助教（批改作业）', category: 'work', weekdays: [3], start: '10:30', end: '12:00', from: ASF, to: AEF, location: '助教办公室' },
];

/**
 * 块状日循环示范（练两天休一天）。**刻意不进上面那 301 天的展开**：
 * 底图展开在 LCG 消费链上，多一条就会挪动之后每一天的记录数，把整份确定性种子改掉；
 * 它在写库前最后追加，历史天保持原样，从今天起真的按「做 2 休 1」长出新格子。
 */
const CYCLE: Spec[] = [
  { title: '健身（力量循环）', category: 'habit', weekdays: [], rrule: dayCycleRrule(2, 1), start: '18:30', end: '19:15', from: addDays(DEMO_TODAY, -4), to: null, location: '健身房' },
];

function toRoutine(s: Spec, presetId: string, nowIso: string): RoutineRow {
  return {
    id: nid('r'), title: s.title, category: s.category, location: s.location,
    weekdays: s.weekdays, week_parity: s.parity ?? 'all', rrule: s.rrule ?? null,
    start_time: s.start, end_time: s.end, start_date: s.from, end_date: s.to,
    cancel_dates: [], move_dates: {}, overrides: {},
    color: null, locked: 1, preset_id: presetId, source: 'preset', external_id: null,
    archived_at: null, created_at: nowIso, updated_at: nowIso,
  };
}

interface TaskSpec {
  title: string; aspect: string; verb: string; entity: string; est: number;
  state?: TaskRow['state']; due?: string; deliverable?: string; first?: string; conc?: number;
  origin?: TaskRow['origin']; notes?: string;
}

/**
 * 事务清单：concreteness 按 PRD §4.7 的「三维各 30 ＋ 估时加分 10」打分。
 * 估时不是门槛（11-24 用户口径），所以没写时长的事务也能到 90；三条必要维度缺任一条都过不了 75。
 */
const TASKS: TaskSpec[] = [
  { title: '高数 B 第三章作业', aspect: 'study/class', verb: 'produce', entity: '高数作业', est: 60, due: DEMO_TODAY, deliverable: '12 题写完拍照上传', first: '打开讲义第 3 章例 5', conc: 100, notes: '每周三交' },
  { title: '操作系统实验报告', aspect: 'study/lab', verb: 'produce', entity: '实验报告', est: 120, due: addDays(DEMO_TODAY, 2), deliverable: 'PDF 提交到课程群', first: '把上次运行的截图贴进模板', conc: 100 },
  { title: '竞赛报名材料', aspect: 'admin', verb: 'admin', entity: '竞赛报名', est: 40, due: addDays(DEMO_TODAY, 5), deliverable: '报名表 + 成绩单 PDF', first: '下载报名表模板', conc: 100, notes: '已顺延两次，是「一直没完成」榜的第一名' },
  { title: '复习概率论期中', aspect: 'study/exam', verb: 'study', entity: '概率论复习', est: 180, due: addDays(DEMO_TODAY, 9), deliverable: '做完 2 套真题', first: '翻到第 4 章课后题', conc: 90 },
  { title: '把专业课的东西整理一下', aspect: 'study', verb: 'study', entity: '', est: 0, state: 'vague', conc: 30, origin: 'voice', notes: '只记了一句：没写交付物、没写起步动作，细节随时能补' },
  { title: '找导师聊科研方向', aspect: 'admin/hr', verb: 'communicate', entity: '导师沟通', est: 45, state: 'ready', conc: 100, due: addDays(DEMO_TODAY, 12), deliverable: '约到本周一个 45 分钟的面谈', first: '发微信问老师这周哪天有空' },
  { title: '投一份实习简历', aspect: 'admin', verb: 'admin', entity: '实习申请', est: 30, state: 'vague', conc: 40, notes: '先记了一句，交付物和起步动作都还没写' },
  { title: '给宿舍换灯的报修', aspect: 'life', verb: 'admin', entity: '报修', est: 10, state: 'done', conc: 100, deliverable: '报修单提交并换好', first: '在宿舍群发报修单' },
  { title: '考研英语单词（阅读词表）', aspect: 'study', verb: 'study', entity: '考研英语', est: 30, state: 'doing', conc: 100, deliverable: '每天 100 个 + 错词抄写', first: '打开 App 到 Unit 12' },
  { title: '帮家里查医保报销材料', aspect: 'admin', verb: 'admin', entity: '医保材料', est: 50, state: 'someday', conc: 40 },
  // 下面 5 件只出现在昨天那批待判格子里：没有 due、也没有后来的排期，
  // 所以推断给不出「再排」证据——§9 要的「5 条 unknown → 置灰」必须在真种子上成立，不能只在夹具里成立。
  { title: '整理错题本', aspect: 'study', verb: 'study', entity: '错题本', est: 45, state: 'ready', conc: 100, first: '把上周错的 8 题抄进本子', deliverable: '错题本上多出 8 题订正' },
  { title: '回导师邮件', aspect: 'admin', verb: 'communicate', entity: '导师沟通', est: 20, state: 'ready', conc: 100, first: '把附件名单补上', deliverable: '改好的名单发出去' },
  { title: '预习线性代数下一章', aspect: 'study/class', verb: 'study', entity: '线性代数', est: 45, state: 'ready', conc: 100, first: '翻到 3.2 节看 2 道例题', deliverable: '2 道例题看完，写下没懂的点' },
  { title: '洗一卷胶片', aspect: 'life', verb: 'life', entity: '胶片', est: 30, state: 'ready', conc: 100, deliverable: '把 36 张底片晾干装袋', first: '把暗袋和药水摆上桌' },
  { title: '约同学打球', aspect: 'social', verb: 'communicate', entity: '打球', est: 60, state: 'ready', conc: 100, deliverable: '群里约到 4 个人', first: '在群里发周六下午的两个时间' },
  { title: '数据结构第七章习题', aspect: 'study/homework', verb: 'produce', entity: '数据结构习题', est: 45, state: 'ready', conc: 100, deliverable: '1-6 题写完', first: '翻到课后题第 1 题' },
];

/**
 * 过去三周的任务史：分析层的四条结论都要在真种子上有样本，否则报告页永远写「样本还不够」，
 * 评审看到的产品等于没做分析。每行给出排期日与实际做的分钟数（0 = 已确认没做）。
 * - 竞赛报名／找导师：反复排、反复没做成 → S2 老完不成，且 admin 这块拖低整体 → S1 短板
 * - 数据结构习题：3 次都按点做完、没推过 → S3 能顺利完成（只报坏消息会被卸载）
 * - 考研英语单词：预估 30 分钟实际 45 上下 → S4 估时偏低
 */
const HISTORY: { title: string; dates: string[]; start: string; act: number[] }[] = [
  { title: '竞赛报名材料', dates: ['2026-11-03', '2026-11-10', '2026-11-15'], start: '17:00', act: [0, 0, 0] },
  { title: '找导师聊科研方向', dates: ['2026-11-04', '2026-11-11', '2026-11-18'], start: '19:30', act: [0, 0, 0] },
  { title: '数据结构第七章习题', dates: ['2026-11-06', '2026-11-13', '2026-11-20'], start: '21:00', act: [45, 40, 50] },
  { title: '考研英语单词（阅读词表）', dates: ['2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20', '2026-11-21'], start: '22:00', act: [45, 50, 40, 45, 50] },
];

function toTask(s: TaskSpec, nowIso: string): TaskRow {
  return {
    id: nid('t'), title: s.title, notes: s.notes ?? null,
    state: s.state ?? 'ready', concreteness: s.conc ?? 0,
    deliverable: s.deliverable ?? null, first_step: s.first ?? null,
    estimate_min: s.est || null, due_date: s.due ?? null,
    routine_id: null, parent_id: null, origin: s.origin ?? 'manual', shift_count: 0,
    aspect: s.aspect, verb_class: s.verb, text_fp: null, entity: s.entity || null,
    created_at: nowIso, updated_at: nowIso,
  };
}

/** 假期：寒暑假里通勤/社团不成立，学期窗口由 start_date/end_date 自己挡住，这里只补两条人工规则 */
function inBreak(d: string) {
  return (d >= '2026-01-25' && d <= '2026-02-27') || (d >= '2026-07-11' && d <= '2026-08-31');
}

const HM = toHM;
const toMin = parseHM;

/** 结局概率按事务性质给：上课点名多、复习/作业最容易不动——这是 S2「一直没完成」能长出东西的原因 */
const DONE_RATE: Record<string, number> = {
  class: 0.9, meeting: 0.86, commute: 0.95, habit: 0.55, work: 0.62, other: 0.6,
};

export interface DemoStats { routines: number; tasks: number; slots: number; logs: number; days: number }

/**
 * 任务格：source=manual（用户自己排的），与底图格 source=routine 区分开——对账时只有 manual 参与「待判」。
 * pin=true 是「只钉了钟点」：约面谈这种事知道几点开始、不知道几点散，所以不替用户编一个结束时间。
 */
function taskSlot(taskId: string, date: string, start: string, mins: number, nowIso: string, pin = false): PlanSlotRow {
  return {
    id: nid('p'), date, task_id: taskId, routine_id: null, start_time: start, end_time: pin ? null : HM(toMin(start) + mins),
    planned_mode: pin ? 'anchor' : 'timed', due_hint: pin ? start.slice(0, 2) + '点后' : null,
    minutes: pin ? null : mins, source: 'manual', confirmed: 1,
    created_at: nowIso, updated_at: nowIso,
  };
}

export async function seedDemo(force = false): Promise<DemoStats | 'skip'> {
  const already = await settingGet('demo_seeded');
  // 只要播过一次就不再自动播：版本号变了也不能在非显式动作时重播——那条路径不清库，会把用户库里变成双份。
  // 想换新种子只能走设置页那个按钮（force → clearAll → 重播）。
  if (!force && already) return 'skip';
  if (force) await clearAll();                                     // 只有「重置演示数据」这个显式动作会清空，冷启永不删数据
  const rnd = lcg(20261124);
  const nowIso = NOW.toISOString();
  await ensureSettings();
  idSeq = 0;

  const routines = [...SPRING, ...FALL, ...LIFE].map(s => toRoutine(s, s.category === 'class' ? 'campus_uni' : 'core', nowIso));
  // 调课与停开：国庆整段停 + 一次「周一的课挪到周二」，用来检验底图的 cancel/move 两条通道。
  // 源日必须真的命中周期：高数 B 是单周 MO/WE/FR，2026-11-09 起是第 37 周（单周），11-11 已停开，所以挪 11-09。
  const gs = routines.find(r => r.title === '高等数学 B' && r.start_date === ASF)!;
  gs.cancel_dates = ['2026-11-11'];
  gs.move_dates = { '2026-11-09': '2026-11-10' };
  const ty = routines.find(r => r.title === '体育（游泳）')!;
  ty.cancel_dates = ['2026-10-01', '2026-10-02', '2026-10-03'];
  // 国庆整段停：课/例会按各自星期停开——这一条同时是 §4.1「停开不影响周次计数」的真机验证
  for (const r of routines) {
    if (r.category !== 'class' && r.category !== 'meeting') continue;
    const span: string[] = [];
    for (let d = '2026-10-01'; d <= '2026-10-07'; d = addDays(d, 1)) {
      const wd = new Date(d + 'T12:00:00').getDay() || 7;
      if (r.weekdays.includes(wd)) span.push(d);
    }
    r.cancel_dates = [...new Set([...r.cancel_dates, ...span])];
  }

  const tasks = TASKS.map(s => toTask(s, nowIso));
  const sig3 = tasks.find(t => t.title === '竞赛报名材料')!;
  sig3.shift_count = 2;                       // 「一直没完成」榜第一名，§2 的 3 点击路径要能落到它

  const slots: PlanSlotRow[] = [];
  const missedSlots: PlanSlotRow[] = [];
  const logs: LogEntryRow[] = [];
  let days = 0;

  // 底图一次展开全部 301 天：种子与真机共用 expandRange，展开规则改了自己就会露馅
  const dates = rangeDates(DEMO_START, DEMO_TODAY);
  const byDay = expandRange(routines, dates, ctx);
  const routineById = new Map(routines.map(r => [r.id, r]));

  for (const d of dates) {
    days++;
    const brk = inBreak(d);
    const insts: RoutineInstance[] = (byDay.get(d) ?? []).filter(
      i => !(brk && (i.title.startsWith('通勤') || i.title.startsWith('社团'))),
    );

    for (const i of insts) {
      const r = routineById.get(i.routine_id)!;
      const plan = toMin(i.end_time) - toMin(i.start_time);
      slots.push({
        id: nid('p'), date: d, task_id: null, routine_id: r.id, start_time: i.start_time, end_time: i.end_time,
        planned_mode: 'timed', due_hint: null, minutes: plan, source: 'routine', confirmed: 1,
        created_at: nowIso, updated_at: nowIso,
      });
      const rate = DONE_RATE[r.category] ?? 0.6;
      if (rnd() > rate) continue;                                  // 没记录 → 交给结局推断判 missed/unknown
      const jitter = 0.85 + rnd() * 0.5;
      const mins = Math.max(10, Math.round(plan * jitter / 5) * 5);
      const over = Math.min(toMin(i.start_time) + mins, 23 * 60 + 55);
      logs.push({
        id: nid('l'), date: d, task_id: null, routine_id: r.id, start_time: i.start_time,
        end_time: HM(over), minutes: mins,
        kind: r.category === 'class' ? 'class' : 'life',
        note: null, source: 'timer', confidence: 1, late_entry: rnd() > 0.9 ? 1 : 0,
        created_at: nowIso, updated_at: nowIso,
      });
    }

    // 计划外：随机 20-90min 的「没排但发生了」，以及 11-22 那个 210min 的黑洞（§9 明确要求）
    if (!brk && rnd() > 0.72) {
      const mins = [20, 30, 45, 60, 90][Math.floor(rnd() * 5)];
      const start = 12 * 60 + Math.floor(rnd() * 8) * 15;
      logs.push({
        id: nid('l'), date: d, task_id: null, routine_id: null, start_time: HM(start), end_time: HM(start + mins),
        minutes: mins, kind: 'break', note: rnd() > 0.5 ? '被拉去帮忙' : '刷手机刷忘了',
        source: 'manual', confidence: 1, late_entry: 1, created_at: nowIso, updated_at: nowIso,
      });
    }
  }

  const holeStart = 13 * 60;
  logs.push({
    id: nid('l'), date: '2026-11-22', task_id: null, routine_id: null, start_time: HM(holeStart),
    end_time: HM(holeStart + 210), minutes: 210, kind: 'life', note: '帮室友搬宿舍，一整个下午没了',
    source: 'manual', confidence: 1, late_entry: 1, created_at: nowIso, updated_at: nowIso,
  });

  // 任务类计划：从今天起往后各排一件（今天到期的高数作业排在今晚）；竞赛报名今天还有一格。
  // 昨天的 5 格故意留给「无记录的待判项」，不与这里重叠——§9 闸门 0 要在同一天里既看到待判又看到已判。
  // 找导师不进这个轮转：它是 anchor 示范格（下面单独排今天），按时长排就白演了。
  const near = tasks.filter(t => t.id !== sig3.id && t.title !== PIN_TITLE && t.state !== 'vague' && t.state !== 'someday' && t.due_date);
  const planDays = [DEMO_TODAY, addDays(DEMO_TODAY, 1), addDays(DEMO_TODAY, 2), addDays(DEMO_TODAY, 3)];
  const planTimes = ['20:00', '15:00', '16:00', '10:30'];
  near.forEach((t, k) => {
    slots.push(taskSlot(t.id, planDays[k % planDays.length], planTimes[k % planTimes.length], Math.min(t.estimate_min ?? 45, 90), nowIso));
  });
  // anchor 示范格排在今天：约了导师 14:00，几点散当场说不清，所以这一格只有起点（PRD §4.7）
  slots.push(taskSlot(tasks.find(t => t.title === PIN_TITLE)!.id, DEMO_TODAY, '14:00', 45, nowIso, true));
  for (const h of HISTORY) {
    const t = tasks.find(x => x.title === h.title)!;
    let previous: PlanSlotRow | undefined;
    h.dates.forEach((date, k) => {
      const mins = t.estimate_min ?? 45;
      const slot = taskSlot(t.id, date, h.start, mins, nowIso);
      if (t.id === sig3.id && previous) {
        previous.shifted_to_date = slot.date;
        slot.shifted_from_id = previous.id;
      }
      previous = slot;
      slots.push(slot);
      if (!h.act[k]) {
        missedSlots.push(slot);
        return;
      }
      logs.push({
        id: nid('l'), date, task_id: t.id, routine_id: null, start_time: h.start,
        end_time: HM(toMin(h.start) + h.act[k]), minutes: h.act[k],
        kind: 'work', note: null, source: 'timer', confidence: 1, late_entry: 0,
        created_at: nowIso, updated_at: nowIso,
      });
    });
  }
  slots.push(taskSlot(sig3.id, DEMO_TODAY, '15:00', 40, nowIso));
  // 昨天留 5 条已计划无记录（只在昨天出现、之后没再排的事务），其中 2 条已被用户裁掉（1 done + 1 不计入）
  // 时段挪到晚上：白天那些格子里底图把时间占满，推断会给出「排他占用」→ 判 missed，§9 要的 unknown 就没了。
  const y = addDays(DEMO_TODAY, -1);
  const loosePool = ['整理错题本', '回导师邮件', '预习线性代数下一章', '洗一卷胶片', '约同学打球']
    .map(title => tasks.find(t => t.title === title)!);
  const loose: PlanSlotRow[] = [];
  for (let k = 0; k < 5; k++) {
    const p = taskSlot(loosePool[k].id, y, HM(18 * 60 + k * 50), 45, nowIso);
    slots.push(p); loose.push(p);
  }
  const outcomes: { slot: PlanSlotRow; state: OutcomeRow['state'] }[] = [
    ...missedSlots.map(slot => ({ slot, state: 'missed' as const })),
    { slot: loose[3], state: 'done' },
    { slot: loose[4], state: 'excluded' },
  ];
  // 其中一条记了 20 分钟就停了：让这一天既有「记了一段但没做完」也有「压根没记」，
  // 也让判完之后 realism/adherence 有非零分子，§9 的「必须出分」才不是空转。
  logs.push({
    id: nid('l'), date: y, task_id: loosePool[0].id, routine_id: null,
    start_time: '18:00', end_time: '18:20', minutes: 20, kind: 'work',
    note: '就翻了二十分钟', source: 'manual', confidence: 1, late_entry: 1,
    created_at: nowIso, updated_at: nowIso,
  });

  // 日循环这条排在最后追加：它不参与上面 301 天的底图展开，见 CYCLE 的注释
  routines.push(...CYCLE.map(s => toRoutine(s, 'core', nowIso)));
  await bulkPut('routine', routines);
  await bulkPut('task', tasks);
  await bulkPut('plan_slot', slots.map(asSlot));
  await bulkPut('log_entry', logs);
  await transact(['outcome', 'setting'], 'readwrite', async (tx) => {
    for (const { slot, state } of outcomes) {
      await tx.objectStore('outcome').put({
        plan_slot_id: slot.id, task_id: slot.task_id, date: slot.date, state, confidence: 1,
        evidence_json: JSON.stringify([{ signal: 'explicit_confirm', strength: 'strong', value: 1, note: '手动判定' }]),
        decided_by: 'user', updated_at: nowIso,
      });
    }
  });
  await put('preset', { id: 'campus_uni', name: '本科 2026 秋（演示）', params_json: JSON.stringify({ anchor_date: ISO, weeks: 20, template: 'campus_uni' }), applied_at: nowIso });
  // 演示数据铺的是校园底图：词表因此多认「学分/绩点」这一层，跟真人点了同一份模板一模一样
  await settingSet('active_template', 'campus_uni');
  await settingSet('anchor_date', ISO);
  await settingSet('demo_seeded', String(DEMO_VERSION));
  await put('outcome_prior', { key: 'forget_rate', value: 0.34 });

  // 种子只写行不结账的话，报告页就是一排「没记够」：历史天按已结账固化进 diff_report 与日桶。
  // 当天不写——「今天这本账还开着」得是真的，不是 UI 演出来的。
  for (const d of rangeDates(DEMO_START, addDays(DEMO_TODAY, -1))) await settleDay(d, { confirm: true });

  return { routines: routines.length, tasks: tasks.length, slots: slots.length, logs: logs.length, days };
}
