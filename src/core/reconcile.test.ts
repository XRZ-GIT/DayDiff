// 对账内核的规则自证：PRD §4.4 的匹配表与 7 桶、analytics §3.0 的结局推断与分母口径，逐条对应一个用例。
// 这里不碰数据库：夹具全是内存对象，跑种子是 src/db 的事（那边再验一次同一条路径）。
import { describe, expect, it } from 'vitest';
import type { LogEntryRow, OutcomeRow, PlanSlotRow, TaskRow } from '../types';
import { CONFIRM_CONFIDENCE, reconcileDay, verifyAccounts, type ReconcileInput } from './reconcile';

const D = '2026-11-20';

function task(id: string, o: Partial<TaskRow> = {}): TaskRow {
  return {
    id, title: '复习概率论期中', notes: null, state: 'ready', concreteness: 100,
    deliverable: null, first_step: null, estimate_min: 60, due_date: null, routine_id: null, parent_id: null,
    origin: 'manual', shift_count: 0, aspect: 'study/exam', verb_class: 'study', text_fp: null, entity: '概率论',
    created_at: 't', updated_at: 't', ...o,
  };
}

function slot(id: string, o: Partial<PlanSlotRow> = {}): PlanSlotRow {
  return {
    id, date: D, task_id: null, routine_id: null, start_time: null, end_time: null, planned_mode: 'list', due_hint: '今天',
    minutes: 60, source: 'manual', confirmed: 1, created_at: 't', updated_at: 't', ...o,
  };
}

function log(id: string, o: Partial<LogEntryRow> = {}): LogEntryRow {
  return {
    id, date: D, task_id: null, routine_id: null, start_time: null, end_time: null, minutes: 60,
    kind: 'work', note: null, source: 'timer', confidence: 1, late_entry: 0, created_at: 't', updated_at: 't', ...o,
  };
}

function ruled(planSlotId: string, state: OutcomeRow['state']): OutcomeRow {
  return { plan_slot_id: planSlotId, task_id: null, date: D, state, confidence: 1, evidence_json: '[]', decided_by: 'user', updated_at: 't' };
}

const timed = (id: string, start: string, end: string, o: Partial<PlanSlotRow> = {}) =>
  slot(id, { planned_mode: 'timed', start_time: start, end_time: end, minutes: null, ...o });

/** 「下午两点开会」：只有钟点、没有区间，会开多久要等散会才知道 */
const pinned = (id: string, start: string, o: Partial<PlanSlotRow> = {}) =>
  slot(id, { planned_mode: 'anchor', start_time: start, end_time: null, minutes: null, due_hint: null, ...o });

const base = (over: Partial<ReconcileInput>): ReconcileInput => ({ date: D, slots: [], logs: [], tasks: [], ...over });

const bucketOf = (r: ReturnType<typeof reconcileDay>, id: string) => r.items.find(i => i.plan_slot_id === id)!;

describe('匹配（PRD §4.4 的六步表）', () => {
  it('步 0：计时器直接绑 task_id，时段不重叠也算匹配，置信 1.0', () => {
    const t = task('t1');
    const r = reconcileDay(base({
      tasks: [t],
      slots: [timed('p1', '09:00', '10:00', { task_id: 't1' })],
      logs: [log('l1', { task_id: 't1', start_time: '20:00', end_time: '21:00', minutes: 60 })],
    }));
    expect(bucketOf(r, 'p1').bucket).toBe('done');
    expect(bucketOf(r, 'p1').match_step).toBe(0);
    expect(bucketOf(r, 'p1').confidence).toBe(1);
  });

  it('步 2：标题相似 + 时段重叠才定案，标出来是猜测', () => {
    const t = task('t1', { title: '考研英语阅读' });
    const r = reconcileDay(base({
      tasks: [t],
      slots: [timed('p1', '14:00', '15:00', { task_id: 't1' })],
      logs: [log('l1', { note: '考研英语 阅读 2 篇', start_time: '14:10', end_time: '14:50', minutes: 40 })],
    }));
    const it1 = bucketOf(r, 'p1');
    expect(it1.match_step).toBe(2);
    expect(it1.actual_min).toBe(40);
  });

  it('anchor（只钉钟点没划区间）靠标题认领，不会被判成「计划外」也不硬凑时段重叠', () => {
    const t = task('t1', { title: '小组讨论', estimate_min: null });
    const r = reconcileDay(base({
      tasks: [t],
      slots: [pinned('p1', '14:00', { task_id: 't1' })],
      logs: [log('l1', { note: '小组讨论 70 分钟', start_time: '14:00', end_time: '15:10', minutes: 70 })],
    }));
    const p1 = bucketOf(r, 'p1');
    expect(p1.match_step).toBe(2);
    expect(p1.actual_min).toBe(70);
    // 没估时就没有比值：老实承认缺基准，而不是拿 0 分钟计划算出「超时 70 分钟」
    expect(p1.planned_min).toBe(0);
    expect(p1.est_missing).toBe(true);
    expect(r.unplanned.length).toBe(0);
  });

  it('步 3：只靠时间重叠的猜测不自动定案——留在未确认等用户点', () => {
    const t = task('t1', { title: '操作系统实验报告' });
    const r = reconcileDay(base({
      tasks: [t],
      slots: [timed('p1', '14:00', '16:00', { task_id: 't1' })],
      logs: [log('l1', { note: '整理桌面', start_time: '14:30', end_time: '15:00', minutes: 30, kind: 'break' })],
    }));
    const it1 = bucketOf(r, 'p1');
    expect(it1.match_step).toBe(3);
    expect(it1.confidence).toBeLessThan(CONFIRM_CONFIDENCE);
    expect(it1.bucket).toBe('unknown');
    expect(it1.outcome).toBe('done_inferred');
    expect(it1.reason).toContain('要你点一下');
  });

  it('步 5/6：谁都对不上的实录进计划外，并带着它自己的 note 作为证据', () => {
    const r = reconcileDay(base({
      tasks: [task('t1', { title: '写周报' })],
      slots: [timed('p1', '09:00', '10:00', { task_id: 't1' })],
      logs: [log('l1', { note: '帮室友搬宿舍', minutes: 210, start_time: '13:00', end_time: '16:30' })],
    }));
    expect(r.unplanned.length).toBe(1);
    expect(r.unplanned[0].bucket).toBe('unplanned');
    expect(r.unplanned[0].title).toContain('搬宿舍');
    expect(r.metrics.unplanned_min).toBe(210);
  });

  it('重叠率按较短的一边算：5 分钟打卡挂在 4 小时计划上，进待确认而不是计划外', () => {
    const t = task('t1', { title: '复习概率论期中' });
    const r = reconcileDay(base({
      tasks: [t],
      slots: [timed('p1', '14:00', '18:00', { task_id: 't1', minutes: 240 })],
      logs: [log('l1', { note: '概率论', start_time: '14:00', end_time: '14:05', minutes: 5 })],
    }));
    const it1 = bucketOf(r, 'p1');
    expect(it1.match_step).toBe(2);
    expect(it1.confidence).toBeLessThan(CONFIRM_CONFIDENCE);
    expect(it1.bucket).toBe('unknown');
    // 时间落在计划里就是这段时间在做这事，不再重复计一笔计划外
    expect(it1.actual_min).toBe(5);
    expect(r.metrics.unplanned_min).toBe(0);
  });
});

describe('7 桶与口径（PRD §4.4 + analytics §3.0）', () => {
  it('超到 1.3 倍进超时桶，缩到 0.7 倍以下进提前收工，中间是完成', () => {
    // 提前收工要求事务自己标了 done：没标的只做了一半，走推断而不是猜「提前」
    const r = reconcileDay(base({
      tasks: [task('ta', { title: '复习概率论期中' }), task('tb', { title: '写英语作文', state: 'done' }), task('tc', { title: '整理线性代数笔记' })],
      slots: [slot('p1', { task_id: 'ta' }), slot('p2', { task_id: 'tb' }), slot('p3', { task_id: 'tc' })],
      logs: [
        log('l1', { task_id: 'ta', minutes: 80, start_time: '09:00', end_time: '10:20' }),
        log('l2', { task_id: 'tb', minutes: 40, start_time: '11:00', end_time: '11:40' }),
        log('l3', { task_id: 'tc', minutes: 60, start_time: '14:00', end_time: '15:00' }),
      ],
    }));
    expect(bucketOf(r, 'p1').bucket).toBe('overrun');
    expect(bucketOf(r, 'p2').bucket).toBe('early');
    expect(bucketOf(r, 'p3').bucket).toBe('done');
    expect(r.metrics.minutes_by_bucket.overrun).toBe(80);
    expect(r.metrics.minutes_by_bucket.early).toBe(40);
    expect(r.metrics.done_cnt).toBe(3);
  });

  it('计划 30 做满 50：比值留得住 1.67，完成度却不许写成 121%', () => {
    const r = reconcileDay(base({
      tasks: [task('t1')],
      slots: [slot('p1', { task_id: 't1', minutes: 30 })],
      logs: [log('l1', { task_id: 't1', minutes: 50, start_time: '09:00', end_time: '09:50' })],
    }));
    expect(r.metrics.minutes_by_bucket.overrun).toBe(50);
    expect(r.metrics.adherence).toBeCloseTo(5 / 3, 5);   // 窗口要靠它加回 Σ做/Σ计划，日子不截断
    expect((r.metrics.score ?? 0)).toBeLessThanOrEqual(100);
  });

  it('没预估又没定时长：超时/提前两桶判不了，但有记录对上就算做了（11-26 改口径：按件不按比值）', () => {
    const t = task('t1', { estimate_min: null });
    const r = reconcileDay(base({
      tasks: [t],
      slots: [slot('p1', { task_id: 't1', minutes: null })],
      logs: [log('l1', { task_id: 't1', minutes: 90, start_time: '09:00', end_time: '10:30' })],
    }));
    const i = bucketOf(r, 'p1');
    expect(i.est_missing).toBe(true);
    expect(i.bucket).toBe('done');
    expect(i.reason).toContain('没定时长');
    // 分钟口径不收它（没有分母），件数口径收：一件排了、一件做成
    expect(r.metrics.adherence).toBeNull();
    expect([r.metrics.item_planned_cnt, r.metrics.item_done_cnt]).toEqual([1, 1]);
  });

  it('旧版目标格的来源可识别为顺延，同一事务另排一期仍待确认', () => {
    const t = task('t1');
    const input = base({
      tasks: [t],
      slots: [timed('p1', '19:00', '20:00', { task_id: 't1' })],
    });
    const later = slot('p9', { date: '2026-11-22', task_id: 't1' });
    const repeated = reconcileDay({ ...input, laterSlots: [later] });
    expect(bucketOf(repeated, 'p1').bucket).toBe('unknown');
    expect(repeated.metrics.shift_cnt).toBe(0);

    const shifted = reconcileDay({ ...input, laterSlots: [{ ...later, shifted_from_id: 'p1' }] });
    expect(bucketOf(shifted, 'p1')).toMatchObject({ bucket: 'shifted', outcome: 'shifted', shifted_to: later.date });
    expect(shifted.metrics).toMatchObject({ shift_cnt: 1, missed_cnt: 0, missed_min: 0, item_planned_cnt: 0 });
  });

  it('顺延腾出的时段留给当天的新计划匹配实录，原事务实录仍保留', () => {
    const result = reconcileDay(base({
      tasks: [task('moved'), task('replacement')],
      slots: [
        timed('p1', '19:00', '20:00', { task_id: 'moved', shifted_to_date: '2026-11-22' }),
        timed('p2', '19:00', '20:00', { task_id: 'replacement' }),
      ],
      logs: [
        log('old', { task_id: 'moved', minutes: 15, start_time: '18:00', end_time: '18:15' }),
        log('new', { task_id: null, minutes: 60, start_time: '19:00', end_time: '20:00' }),
      ],
    }));
    expect(bucketOf(result, 'p1')).toMatchObject({ bucket: 'shifted', log_ids: ['old'], actual_min: 15 });
    expect(bucketOf(result, 'p2').log_ids).toEqual(['new']);
  });

  it('计划时段被底图占满 → 没做；一件证据都没有 → 未确认，不冤枉', () => {
    const t = task('t1');
    const occupied = reconcileDay(base({
      tasks: [t],
      slots: [timed('p1', '10:00', '11:00', { task_id: 't1' })],
      logs: [log('l1', { routine_id: 'r1', kind: 'class', minutes: 60, start_time: '10:00', end_time: '11:00' })],
    }));
    expect(bucketOf(occupied, 'p1').bucket).toBe('missed');
    expect(bucketOf(occupied, 'p1').evidence.some(e => e.signal === 'exclusive_occupancy')).toBe(true);

    const silent = reconcileDay(base({ tasks: [t], slots: [slot('p1', { task_id: 't1' })] }));
    expect(bucketOf(silent, 'p1').bucket).toBe('unknown');
    expect(bucketOf(silent, 'p1').reason).toContain('确认做没做');
    expect(silent.metrics.score_gate).toBe('no_record');
    expect(silent.metrics.score).toBeNull();
  });

  it('forget_rate 越高越不敢判没做：占用证据低于门槛时仍待确认', () => {
    const input = {
      tasks: [task('t1')],
      slots: [timed('p1', '19:00', '20:00', { task_id: 't1' })],
      logs: [log('other', { routine_id: 'r1', kind: 'class', minutes: 60, start_time: '19:00', end_time: '20:00' })],
    };
    expect(bucketOf(reconcileDay(base(input)), 'p1').bucket).toBe('missed');
    const loose = reconcileDay(base({ ...input, forgetRate: 0.95 }));
    expect(bucketOf(loose, 'p1').bucket).toBe('unknown');
    expect(bucketOf(loose, 'p1').reason).toContain('做了没记');
  });

  it('当天记录密度不足中位数四成 → 这一天的未记录项一律不判没做', () => {
    const t = task('t1');
    const r = reconcileDay(base({
      tasks: [t],
      slots: [timed('p1', '10:00', '11:00', { task_id: 't1' })],
      logs: [log('l1', { routine_id: 'r1', kind: 'class', minutes: 60, start_time: '10:00', end_time: '11:00' })],
      medianLogCnt: 10,
    }));
    expect(bucketOf(r, 'p1').bucket).toBe('unknown');
    expect(bucketOf(r, 'p1').evidence.some(e => e.signal === 'low_density')).toBe(true);
  });

  it('日常分两类：自主日常（habit）进判定，固定占用（class/shift/commute）仍是底图', () => {
    // 用户：「日常事情无法对账？」——根因是 isBaselineSlot 只看 source==='routine'，
    // 把健身这种自己要做的事和上课一样当成占用，于是它既不进 7 桶也进不了待判队列。
    const r = reconcileDay(base({
      tasks: [task('t1')],
      slots: [
        timed('p_class', '10:00', '11:00', { source: 'routine', routine_id: 'rC', minutes: 60 }),
        timed('p_gym', '18:00', '19:00', { source: 'routine', routine_id: 'rH', minutes: 60 }),
      ],
      logs: [log('l_gym', { routine_id: 'rH', minutes: 60, start_time: '18:00', end_time: '19:00' })],
      routineCats: { rC: 'class', rH: 'habit' },
    }));
    expect(r.items.map(i => i.plan_slot_id)).toEqual(['p_gym']);
    expect(r.metrics.planned_min).toBe(60);        // 只有健身那格进分母，课不进
    expect(r.metrics.baseline_min).toBe(60);       // 课那格是占用
    expect(r.metrics.unplanned_min).toBe(0);       // 健身那段被计划认领走了，不算「计划外」
    expect(r.items[0].actual_min).toBe(60);        // 那条健身实录要能被认领回来
  });

  it('自主日常当天没记录＝没做，不挂待判（用户拍板：别拦结论）', () => {
    const r = reconcileDay(base({
      tasks: [task('t1')],
      slots: [timed('p_gym', '18:00', '19:00', { source: 'routine', routine_id: 'rH', minutes: 60 })],
      logs: [], routineCats: { rH: 'habit' },
    }));
    expect(r.items.map(i => i.bucket)).toEqual(['missed']);
    expect(r.metrics.unknown_cnt).toBe(0);
    expect(r.metrics.missed_cnt).toBe(1);
  });

  it('日常漏记不拖累可信度：自己排的事结完账就出分', () => {
    const r = reconcileDay(base({
      tasks: [task('t1')],
      slots: [
        timed('p1', '09:00', '10:00', { task_id: 't1', minutes: 60 }),
        timed('p_gym', '18:00', '19:00', { source: 'routine', routine_id: 'rH', minutes: 60 }),
      ],
      logs: [log('l1', { task_id: 't1', minutes: 60, start_time: '09:00', end_time: '10:00' })],
      routineCats: { rH: 'habit' },
    }));
    expect(r.metrics.record_trust).toBe(1);        // 可信度只看自己排的那件
    expect(r.metrics.score_gate).toBe('ok');       // 闸门 0 不再被一条日常关掉
    expect(r.items.find(i => i.plan_slot_id === 'p_gym')!.bucket).toBe('missed');
  });

  it('查不到 category 的 routine 格（日常已删/旧数据无链接）仍按底图，不凭空多出一条待判', () => {
    const r = reconcileDay(base({
      tasks: [task('t1')],
      slots: [timed('p_old', '10:00', '11:00', { source: 'routine', minutes: 60 })],
      logs: [], routineCats: {},
    }));
    expect(r.items).toHaveLength(0);
    expect(r.metrics.planned_min).toBe(0);
  });

  it('底图块不进 7 桶、不进 planned_min：上课时长走 baseline', () => {
    const r = reconcileDay(base({
      tasks: [task('t1')],
      slots: [
        slot('p1', { task_id: 't1', minutes: 60 }),
        timed('p2', '10:00', '12:00', { source: 'routine', minutes: 120, start_time: '10:00', end_time: '12:00' }),
      ],
      logs: [log('l1', { task_id: 't1', minutes: 60, start_time: '20:00', end_time: '21:00' }),
             log('l2', { routine_id: 'r1', minutes: 120, start_time: '10:00', end_time: '12:00', kind: 'class' })],
    }));
    expect(r.items.filter(i => i.plan_slot_id === 'p2')).toHaveLength(0);
    expect(r.metrics.planned_min).toBe(60);
    expect(r.metrics.baseline_min).toBe(120);
    expect(r.metrics.record_trust).toBeCloseTo(1, 5);
  });

  it('用户裁定优先于信号：不计入既扣分母也扣实录，且不进 unknown_cnt', () => {
    const t = task('t1');
    const r = reconcileDay(base({
      tasks: [t],
      slots: [slot('p1', { task_id: 't1' }), slot('p2', { task_id: 't1' })],
      logs: [log('l1', { task_id: 't1', minutes: 60, start_time: '09:00', end_time: '10:00' })],
      outcomes: [ruled('p2', 'excluded')],
    }));
    expect(bucketOf(r, 'p2').bucket).toBe('excluded');
    expect(r.metrics.planned_min).toBe(60);
    expect(r.metrics.excluded_min).toBe(60);
    expect(r.metrics.excluded_cnt).toBe(1);
    expect(r.metrics.unknown_cnt).toBe(0);
    expect(r.metrics.minutes_by_bucket.excluded).toBe(60);
  });

  it('主动放弃留在分母：task.state=dropped 不算不计入，扣的是分子', () => {
    const r = reconcileDay(base({
      tasks: [task('t1', { state: 'dropped' })],
      slots: [slot('p1', { task_id: 't1' })],
    }));
    expect(bucketOf(r, 'p1').bucket).toBe('dropped');
    expect(r.metrics.planned_min).toBe(60);
    expect(r.metrics.excluded_min).toBe(0);
    expect(r.metrics.adherence).toBe(0);
  });

  it('闸门 0 可复现：5 条未确认不评分；判掉 3 条（含 1 条不计入）就必须出分', () => {
    const tasks = [1, 2, 3, 4, 5].map(k => task('t' + k, { title: '复习第' + k + '章' }));
    const five = [1, 2, 3, 4, 5].map(k => slot('p' + k, { task_id: 't' + k }));
    const grey = reconcileDay(base({
      tasks,
      slots: five,
      logs: five.map((_, k) => log('x' + k, { minutes: 5, note: '倒了杯水' })),
    }));
    expect(grey.metrics.unknown_cnt).toBe(5);
    expect(grey.metrics.record_trust).toBe(0);
    expect(grey.metrics.score_gate).toBe('low_trust');
    expect(grey.metrics.score).toBeNull();

    const judged = reconcileDay(base({
      tasks,
      slots: five,
      logs: [log('l1', { task_id: 't1', minutes: 60, start_time: '09:00', end_time: '10:00' }),
             log('l2', { task_id: 't2', minutes: 60, start_time: '11:00', end_time: '12:00' })],
      outcomes: [ruled('p3', 'done'), ruled('p4', 'excluded')],
    }));
    expect(judged.metrics.unknown_cnt).toBe(1);
    expect(judged.metrics.excluded_cnt).toBe(1);
    expect(judged.metrics.planned_min).toBe(240);
    expect(judged.metrics.record_trust).toBeCloseTo(0.8, 5);
    expect(judged.metrics.score_gate).toBe('ok');
    // 11-26 起 score = 做成件 / 排了件（不计入的那件不进分母）：4 件里做成 3 件 = 75，不再按分钟加权
    expect(judged.metrics.score).toBe(75);
  });

  it('可信度问的是「这格结没结账」：计划 90 只记到 1min，判过之后照样满分', () => {
    const r = reconcileDay(base({
      tasks: [task('t1')],
      slots: [timed('p1', '08:00', '09:30', { task_id: 't1', minutes: 90 })],
      logs: [log('l1', { task_id: 't1', minutes: 1, start_time: '03:33', end_time: '03:34' }),
             log('l2', { minutes: 40, note: '下午和同学讨论实验' })],
      outcomes: [ruled('p1', 'done')],
    }));
    expect(r.metrics.record_trust).toBe(1);
    expect(r.metrics.score_gate).toBe('ok');
    expect(r.narrative).not.toContain('。，');
  });

  it('两个空态：压根没计划 vs 一天啥也没记，都不评分但话要说清楚', () => {
    const noPlan = reconcileDay(base({ logs: [log('l1', { minutes: 30, start_time: '09:00', end_time: '09:30' })] }));
    expect(noPlan.metrics.planned_min).toBe(0);
    expect(noPlan.metrics.score_gate).toBe('no_plan');
    expect(noPlan.metrics.score).toBeNull();
    expect(noPlan.metrics.unplanned_min).toBe(30);

    const blank = reconcileDay(base({}));
    expect(blank.metrics.score_gate).toBe('no_plan');
    expect(blank.items).toHaveLength(0);
    expect(blank.unplanned).toHaveLength(0);
  });

  it('§9 验收原样跑一遍：5 条 45min 待判，判掉 3 条（1 做了 + 1 没做 + 1 不计入）踩到 0.6 就出分', () => {
    const tasks = [1, 2, 3, 4, 5].map(k => task('t' + k, { title: '事务' + k }));
    const slots = [1, 2, 3, 4, 5].map(k => slot('p' + k, { task_id: 't' + k, minutes: 45 }));
    const logs = [log('l0', { minutes: 10, note: '接了个电话' })];   // actual>0，闸门才轮到可信度这一档
    const grey = reconcileDay(base({ tasks, slots, logs }));
    expect(grey.metrics.unknown_cnt).toBe(5);
    expect(grey.metrics.record_trust).toBe(0);
    expect(grey.metrics.score_gate).toBe('low_trust');
    expect(grey.metrics.score).toBeNull();

    const settled = reconcileDay(base({
      tasks,
      slots,
      logs: [...logs, log('l1', { task_id: 't1', minutes: 45, start_time: '09:00', end_time: '09:45' })],
      outcomes: [ruled('p1', 'done'), ruled('p2', 'missed'), ruled('p3', 'excluded')],
    }));
    expect(settled.metrics.record_trust).toBeCloseTo(0.6, 6);
    expect(settled.metrics.planned_min).toBe(180);
    expect(settled.metrics.planned_gross_min).toBe(225);
    expect(settled.metrics.score_gate).toBe('ok');
    expect(settled.metrics.score).not.toBeNull();
    expect(settled.narrative).toContain('1 件你判定不计入');
  });

  it('生活类不进完成率：吃两顿饭不能算成没学习', () => {
    const r = reconcileDay(base({
      tasks: [task('ta'), task('tb', { title: '和室友吃饭', aspect: 'life/social', estimate_min: 30 })],
      slots: [slot('p1', { task_id: 'ta' }), slot('p2', { task_id: 'tb', minutes: 30 })],
      logs: [log('l1', { task_id: 'ta', minutes: 60, start_time: '09:00', end_time: '10:00' }),
             log('l2', { task_id: 'tb', minutes: 30, start_time: '12:00', end_time: '12:30', kind: 'life' })],
    }));
    expect(bucketOf(r, 'p2').work).toBe(false);
    expect(r.metrics.planned_min).toBe(90);
    expect(r.metrics.planned_work_min).toBe(60);
    expect(r.metrics.adherence).toBeCloseTo(1, 5);
  });
});

describe('没时长的事按件算（用户 11-26：报告不该全按时间，没有时间的事应该按事情）', () => {
  it('anchor 只钉了钟点：有实录对上就算做了，不再挂成「没判定」', () => {
    const r = reconcileDay(base({
      tasks: [task('t1', { title: '小组讨论', estimate_min: null })],
      slots: [pinned('p1', '14:00', { task_id: 't1' })],
      logs: [log('l1', { task_id: 't1', start_time: '14:00', end_time: '15:10', minutes: 70 })],
    }));
    expect(r.items.map(i => i.bucket)).toEqual(['done']);
    expect(r.metrics.unknown_cnt).toBe(0);
    expect(r.metrics.item_done_cnt).toBe(1);
    expect(r.metrics.timeless_cnt).toBe(1);
  });

  it('清单件（连钟点都没有）走同一条路：做没做只问有没有记录', () => {
    const r = reconcileDay(base({
      tasks: [task('t1', { title: '交表格', estimate_min: null })],
      slots: [slot('p1', { task_id: 't1', minutes: null })],
      logs: [log('l1', { task_id: 't1', minutes: 8 })],
    }));
    expect(r.items.map(i => i.bucket)).toEqual(['done']);
  });

  it('没基准的实录分钟不灌进完成率，件数另给一个数', () => {
    const r = reconcileDay(base({
      tasks: [task('t1'), task('t2', { title: '取快递', estimate_min: null })],
      slots: [timed('p1', '09:00', '10:00', { task_id: 't1', minutes: 60 }), pinned('p2', '10:00', { task_id: 't2' })],
      logs: [
        log('l1', { task_id: 't1', start_time: '09:00', end_time: '10:00', minutes: 60 }),
        log('l2', { task_id: 't2', start_time: '10:00', end_time: '12:00', minutes: 120 }),
      ],
    }));
    expect(r.metrics.adherence).toBe(1);        // 60/60，p2 那 120 分钟没有基准，不进这把尺子
    expect(r.metrics.timeless_min).toBe(120);   // 但账要看得见
    expect(r.metrics.item_rate).toBe(1);        // 两件都做了
  });

  it('整天都没定时长也照样出分：完成度本来就是按件的', () => {
    const r = reconcileDay(base({
      tasks: [task('t1', { estimate_min: null })],
      slots: [slot('p1', { task_id: 't1', minutes: null })],
      logs: [log('l1', { task_id: 't1', minutes: 15 })],
    }));
    expect(r.metrics.score_gate).toBe('ok');
    expect(r.metrics.score).toBe(100);
    expect(r.narrative).toContain('1 件');
  });

  it('没定时长又查无实录：仍是待判，不替他认「没做」', () => {
    const r = reconcileDay(base({
      tasks: [task('t1', { estimate_min: null })],
      slots: [slot('p1', { task_id: 't1', minutes: null })],
      logs: [],
    }));
    expect(r.items.map(i => i.bucket)).toEqual(['unknown']);
  });

  it('四件里做掉两件半：件数率按时算的率各说各的', () => {
    const r = reconcileDay(base({
      tasks: [task('a'), task('b', { title: '交表格' }), task('c', { title: '取快递' }), task('d', { title: '回邮件' })],
      slots: [
        timed('p1', '09:00', '10:00', { task_id: 'a', minutes: 60 }),
        slot('p2', { task_id: 'b', minutes: null }),
        slot('p3', { task_id: 'c', minutes: null }),
        slot('p4', { task_id: 'd', minutes: null }),
      ],
      logs: [log('l1', { task_id: 'a', start_time: '09:00', end_time: '10:00', minutes: 60 }), log('l2', { task_id: 'b', minutes: 10 })],
    }));
    expect([r.metrics.item_planned_cnt, r.metrics.item_done_cnt]).toEqual([4, 2]);
    expect(r.metrics.item_rate).toBeCloseTo(0.5, 4);
    expect(r.metrics.adherence).toBe(1);
  });
});

describe('完成度按件算（用户 11-26：有的事就是长有的事就是短，按时间算不合理）', () => {
  it('一件 10 分钟和一件 300 分钟等重：两件都做成就是 100%', () => {
    const r = reconcileDay(base({
      tasks: [task('a', { title: '打卡' }), task('b', { title: '复习期中', estimate_min: 300 })],
      slots: [timed('p1', '09:00', '09:10', { task_id: 'a', minutes: 10 }), timed('p2', '10:00', '15:00', { task_id: 'b', minutes: 300 })],
      logs: [
        log('l1', { task_id: 'a', start_time: '09:00', end_time: '09:10', minutes: 10 }),
        log('l2', { task_id: 'b', start_time: '10:00', end_time: '15:00', minutes: 300 }),
      ],
    }));
    expect([r.metrics.item_planned_cnt, r.metrics.item_done_cnt, r.metrics.score]).toEqual([2, 2, 100]);
  });

  it('短的那件做成了、长的那件没做：完成度是 1/2，不是分钟的零头', () => {
    const r = reconcileDay(base({
      tasks: [task('a', { title: '打卡' }), task('b', { title: '复习期中', estimate_min: 300 })],
      slots: [timed('p1', '09:00', '09:10', { task_id: 'a', minutes: 10 }), timed('p2', '10:00', '15:00', { task_id: 'b', minutes: 300 })],
      logs: [log('l1', { task_id: 'a', start_time: '09:00', end_time: '09:10', minutes: 10 })],
      outcomes: [ruled('p2', 'missed')],       // 长的那件判过「没做」：账结完了，完成度才说话
      medianLogCnt: 1,
    }));
    expect(r.metrics.item_rate).toBe(0.5);
    expect(r.metrics.score).toBe(50);
    expect((r.metrics.adherence ?? 0) < 0.2).toBe(true);   // 分钟那把尺子仍在，但只用于估时，不当完成度
  });

  it('做完了就不扣：排 30 分钟做了 120 分钟，完成度仍是 100%', () => {
    const r = reconcileDay(base({
      tasks: [task('a', { title: '写周报' })],
      slots: [timed('p1', '09:00', '09:30', { task_id: 'a', minutes: 30 })],
      logs: [log('l1', { task_id: 'a', start_time: '09:00', end_time: '11:00', minutes: 120 })],
    }));
    expect(r.items.map(i => i.bucket)).toEqual(['overrun']);
    expect(r.metrics.score).toBe(100);
  });

  it('可信度也按件：6 件里 2 件没判定就是 0.67，与长短无关', () => {
    // 四件排 60 分钟做满、两件晚上排了没记录（没被别的事盖住，所以是「没判定」而不是「没做」）
    const spans = [['09:00', '10:00'], ['11:00', '12:00'], ['13:00', '14:00'], ['15:00', '16:00']];
    const done = spans.map(([a, b], k) => ({ t: task('td' + k), s: timed('pd' + k, a, b, { task_id: 'td' + k, minutes: 60 }) }));
    const openTwo = [['20:00', '20:30'], ['21:00', '21:30']].map(([a, b], k) => ({ t: task('to' + k), s: timed('po' + k, a, b, { task_id: 'to' + k, minutes: 30 }) }));
    const rows = [...done, ...openTwo];
    const r = reconcileDay(base({
      tasks: rows.map(x => x.t),
      slots: rows.map(x => x.s),
      logs: done.map((x, k) => log('l' + k, { task_id: x.t.id, start_time: spans[k][0], end_time: spans[k][1], minutes: 60 })),
      medianLogCnt: 4,
    }));
    expect([r.metrics.unknown_cnt, r.metrics.item_planned_cnt, r.metrics.item_done_cnt]).toEqual([2, 6, 4]);
    expect(Math.round((r.metrics.record_trust ?? 0) * 100) / 100).toBe(0.67);
    expect(r.metrics.score).toBe(67);
  });
});

describe('桶账对得上（design §9）+ 日终模板句', () => {
  const richInput: ReconcileInput = {
    date: D,
    tasks: [task('t1'), task('t2', { title: '写数据结构作业', aspect: 'study/homework' }),
            task('t3', { title: '整理线性代数笔记', state: 'dropped' })],
    slots: [
      slot('p1', { task_id: 't1' }),
      slot('p2', { task_id: 't2' }),
      slot('p3', { task_id: 't3' }),
      slot('p4', { task_id: 't1', minutes: 30 }),
      timed('p5', '10:00', '12:00', { source: 'routine', minutes: 120 }),
    ],
    logs: [
      log('l1', { task_id: 't1', minutes: 60, start_time: '09:00', end_time: '10:00' }),
      log('l2', { minutes: 45, start_time: '13:00', end_time: '13:45', note: '帮室友搬宿舍' }),
      log('l3', { routine_id: 'r1', kind: 'class', minutes: 120, start_time: '10:00', end_time: '12:00' }),
    ],
    outcomes: [ruled('p4', 'excluded')],
  };

  it('实录、计划、计划外、不计入四条差额全为 0', () => {
    const res = reconcileDay(richInput);
    const check = verifyAccounts(res, richInput);
    expect(check).toEqual({ actualDelta: 0, plannedDelta: 0, unplannedDelta: 0, excludedDelta: 0 });
    // 同一批数据在 metric_bucket 与 items_json 两套口径下必须同源：桶时长之和 = 实录 + 计划外 − 底图
    const bucketSum = Object.values(res.metrics.minutes_by_bucket).reduce((s, v) => s + v, 0);
    expect(bucketSum).toBeGreaterThan(0);
    expect(res.items.filter(i => i.plan_slot_id === 'p5')).toHaveLength(0);
  });

  it('模板句把该说的一次说完：做完／没确认／计划外／不计入', () => {
    const res = reconcileDay(richInput);
    expect(res.narrative).toContain('计划 3h');
    expect(res.narrative).toContain('实际投入 1h');
    expect(res.narrative).toContain('做成 1/3 件');
    expect(res.narrative).toContain('1 件没确认做没做');
    expect(res.narrative).toContain('计划外');
    expect(res.narrative).toContain('1 件你判定不计入，已从分母扣除');
    expect(res.narrative).not.toMatch(/undefined|NaN/);
  });
});
