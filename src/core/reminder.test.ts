// M6 提醒规则的判据自证（PRD §4.6 表 + §5.5 合并/上限）：全部走纯函数，时刻用注入的 now。
import { describe, expect, it } from 'vitest';
import type { ReminderCtx, ReminderDraft } from './reminder';
import {
  DEFAULT_REMINDER_SETTINGS, REMINDER_ACTIONS, REMINDER_RULES, dueReminders, gateReminder, softenForVague,
} from './reminder';

const base: ReminderCtx = { date: '2026-11-24', now: '08:00' };
const run = (ctx: Partial<ReminderCtx>) => dueReminders({ ...base, ...ctx } as ReminderCtx);
const pick = (rs: ReminderDraft[], kind: string) => rs.filter(r => r.kind === kind);

describe('规则登记表', () => {
  it('PRD §4.6 的 6 条都在表里，默认全开', () => {
    expect(Object.keys(REMINDER_RULES).sort()).toEqual(
      ['before_routine', 'day_close', 'insight', 'overflow', 'overdue_shift', 'plan_start', 'vague_pile', 'week_report'].sort());
    for (const r of Object.values(REMINDER_RULES)) expect(r.enabled).toBe(1);
    expect(REMINDER_RULES.before_routine.lead_min).toBe(10);      // A6 写的是提前 10 分钟
    expect(DEFAULT_REMINDER_SETTINGS.daily_cap).toBe(8);
  });
});

describe('before_routine', () => {
  const ins = { routine_id: 'r1', title: '高等数学 B', start_time: '08:30', end_time: '10:00', location: 'A302', hard: true };
  it('提前量之内命中，文案带剩余分钟与地点', () => {
    const r = run({ now: '08:05', instances: [ins] });
    expect(pick(r.items, 'before_routine').length).toBe(1);
    const d = pick(r.items, 'before_routine')[0];
    expect(d.text).toContain('还有 25 分钟');
    expect(d.text).toContain('A302');
    expect(d.rule_id).toBe('before_routine:r1');
    expect(gateReminder(d.text, d.actions)).toBeNull();
  });
  it('硬约至少提前 30 分钟，软约按 lead_min', () => {
    expect(pick(run({ now: '08:25', instances: [ins] }).items, 'before_routine').length).toBe(1);   // 还剩 5 分钟
    const soft = { ...ins, routine_id: 'r2', hard: false };
    expect(pick(run({ now: '08:12', instances: [soft] }).items, 'before_routine')).toHaveLength(0); // 还剩 18 分钟，超出软约的 10 分钟窗
    expect(pick(run({ now: '08:12', instances: [ins] }).items, 'before_routine').length).toBe(1);   // 硬约提前 30 分钟，照提
    expect(pick(run({ now: '08:22', instances: [soft] }).items, 'before_routine').length).toBe(1);
  });
  it('已经开始了就不再提「还有几分钟」，交给 plan_start', () => {
    expect(pick(run({ now: '08:35', instances: [ins] }).items, 'before_routine')).toHaveLength(0);
  });
  it('规则关掉后一条都不发，且留下 why', () => {
    const r = run({ now: '08:05', instances: [ins], off: ['before_routine'] });
    expect(pick(r.items, 'before_routine')).toHaveLength(0);
    expect(r.skipped).toContainEqual({ kind: 'before_routine', why: 'off' });
  });
});

describe('plan_start', () => {
  const sl = { id: 'p1', task_id: 't1', title: '线性代数习题 2', start_time: '10:00', end_time: '11:00', planned_mode: 'timed' as const, minutes: 60, due_date: null, shift_count: 0, state: 'ready' as const, has_log: false, done: false };
  it('开始 3 分钟后还没实录才提，动作是计时或挪走', () => {
    expect(pick(run({ now: '10:02', slots: [sl] }).items, 'plan_start')).toHaveLength(0);
    const d = pick(run({ now: '10:20', slots: [sl] }).items, 'plan_start')[0];
    expect(d.text).toContain('该做「线性代数习题 2」了');
    expect(d.actions).toEqual(['timer.one', 'task.tomorrow']);
    expect(d.rule_id).toBe('plan_start:p1');
  });
  it('已有实录、已完成、清单轨都不提', () => {
    expect(pick(run({ now: '10:20', slots: [{ ...sl, has_log: true }] }).items, 'plan_start')).toHaveLength(0);
    expect(pick(run({ now: '10:20', slots: [{ ...sl, done: true }] }).items, 'plan_start')).toHaveLength(0);
    expect(pick(run({ now: '10:20', slots: [{ ...sl, planned_mode: 'list' as const, start_time: null }] }).items, 'plan_start')).toHaveLength(0);
  });
});

describe('overdue_shift（顺延 / 过期 / 到期）', () => {
  const sl = { id: 'p1', task_id: 't1', title: '准备考研', start_time: null, end_time: null, planned_mode: 'list' as const, minutes: 90, due_date: null, shift_count: 3, state: 'ready' as const, has_log: false, done: false };
  it('顺延到阈值才 nag', () => {
    expect(pick(run({ now: '10:00', slots: [{ ...sl, shift_count: 1 }] }).items, 'overdue_shift')).toHaveLength(0);
    const d = pick(run({ now: '10:00', slots: [sl] }).items, 'overdue_shift')[0];
    expect(d.text).toBe('「准备考研」已顺延 3 次');
    expect(d.actions).toEqual(['task.split', 'task.drop']);
  });
  it('过期、今天到期、还剩几天各自一句话', () => {
    const due = { ...sl, shift_count: 0, due_date: '2026-11-24' };
    expect(pick(run({ now: '10:00', slots: [due] }).items, 'overdue_shift')[0].text).toBe('「准备考研」今天到期');
    expect(pick(run({ now: '10:00', slots: [{ ...due, due_date: '2026-11-21' }] }).items, 'overdue_shift')[0].text).toBe('「准备考研」过期 3 天了');
    const soon = pick(run({ now: '10:00', slots: [{ ...due, due_date: '2026-11-27' }] }).items, 'overdue_shift')[0];
    expect(soon.text).toBe('「准备考研」还剩 3 天到期');
    expect(soon.actions).toEqual(['timer.one', 'task.tomorrow']);
    expect(pick(run({ now: '10:00', slots: [{ ...due, due_date: '2026-12-30' }] }).items, 'overdue_shift')).toHaveLength(0);
  });
  it('同一事务的多个计划块只提一次', () => {
    const rs = run({ now: '10:00', slots: [sl, { ...sl, id: 'p2' }] });
    expect(pick(rs.items, 'overdue_shift')).toHaveLength(1);
  });
});

describe('day_close / vague_pile / week_report', () => {
  it('21:30 之前不催结账，结过账就闭嘴', () => {
    const report = { confirmed_at: null, pending_cnt: 2 };
    expect(pick(run({ now: '20:00', report }).items, 'day_close')).toHaveLength(0);
    const d = pick(run({ now: '22:10', report }).items, 'day_close')[0];
    expect(d.text).toBe('还差 2 条没对账，30 秒结个账');
    expect(pick(run({ now: '22:10', report: { confirmed_at: 'x', pending_cnt: 2 } }).items, 'day_close')).toHaveLength(0);
    expect(pick(run({ now: '22:10', report: { confirmed_at: null, pending_cnt: 0 } }).items, 'day_close')).toHaveLength(0);
  });
  it('积压 3 件以上、压了 7 天以上才催「还有 N 件只写了一句话」', () => {
    const v = (id: string, age: number) => ({ id, title: 'x' + id, age_days: age, concreteness: 25 });
    expect(pick(run({ vague: [v('a', 9), v('b', 9)] }).items, 'vague_pile')).toHaveLength(0);
    expect(pick(run({ vague: [v('a', 9), v('b', 9), v('c', 2)] }).items, 'vague_pile')).toHaveLength(0);  // 没压够天数
    const d = pick(run({ vague: [v('a', 9), v('b', 9), v('c', 9)] }).items, 'vague_pile')[0];
    expect(d.text).toBe('还有 3 件事只写了一句话，补一句对账更准');
    expect(d.actions).toEqual(['view.clarify', 'task.split']);   // 收集箱页删了，动作开的是今日页那层补齐
  });
  it('周报只在周日到点发', () => {
    expect(pick(run({ now: '21:00', is_week_end: false }).items, 'week_report')).toHaveLength(0);
    expect(pick(run({ now: '19:00', is_week_end: true }).items, 'week_report')).toHaveLength(0);
    const d = pick(run({ now: '20:30', is_week_end: true }).items, 'week_report')[0];
    expect(d.text).toBe('本周报告已生成');
    expect(d.actions).toEqual(['view.report']);
  });
});

describe('结论进提醒中心', () => {
  const ins = { id: 'i1', headline: '「竞赛报名材料」排了 3 次，3 次没做成', action_id: 'task.split', severity: 'warn' as const };
  it('每条未认领的结论都进列表，幂等键按 insight id', () => {
    const d = pick(run({ insights: [ins] }).items, 'insight')[0];
    expect(d.rule_id).toBe('insight:i1');
    expect(d.text).toBe(ins.headline);
    expect(d.actions).toEqual(['task.split']);
  });
  it('好消息排到坏消息后面', () => {
    const rs = run({ insights: [ins, { ...ins, id: 'i2', headline: '3 次都按时做完了', severity: 'good' as const }] });
    expect(rs.items[0].rule_id).toBe('insight:i1');
    expect(rs.items[1].rule_id).toBe('insight:i2');
  });
});

describe('合并与日预算（PRD §5.5）', () => {
  const mk = (n: number) => Array.from({ length: n }, (_, i) => (
    { id: 'p' + i, task_id: 't' + i, title: '事务' + i, start_time: '09:00', end_time: '10:00', planned_mode: 'timed' as const, minutes: 30, due_date: null, shift_count: 0, state: 'ready' as const, has_log: false, done: false }));
  it('同一事务被两条规则命中 → 只留最高优先级，被合并的规则留痕', () => {
    const rs = run({
      now: '10:20',
      slots: [{ id: 'p1', task_id: 't1', title: '线性代数习题', start_time: '10:00', end_time: '11:00', planned_mode: 'timed' as const, minutes: 60, due_date: null, shift_count: 4, state: 'ready' as const, has_log: false, done: false }],
    });
    expect(rs.items).toHaveLength(1);
    expect(rs.items[0].kind).toBe('plan_start');            // 80 > 60
    expect(rs.items[0].merged).toEqual(['overdue_shift']);
  });
  it('超过 8 条 → 截到 8 条并补一条摘要，其余不许悄悄丢', () => {
    const rs = run({ now: '10:20', slots: mk(10) });
    expect(pick(rs.items, 'plan_start')).toHaveLength(8);
    expect(rs.dropped).toBe(2);
    const ov = pick(rs.items, 'overflow')[0];
    expect(ov.text).toBe('还有 2 条提醒，去提醒中心看');
    expect(ov.rule_id).toBe('overflow:-');
  });
  it('上限调成 1：留最高优先级那条，其余转摘要', () => {
    const rs = run({ now: '10:20', slots: mk(3), settings: { daily_cap: 1 } });
    expect(rs.items).toHaveLength(2);
    expect(rs.dropped).toBe(2);
  });
  it('排序按优先级：日常在前，其次该开始，最后催结账', () => {
    const rs = run({
      now: '22:40',
      instances: [{ routine_id: 'r1', title: '健身', start_time: '22:50', end_time: '23:40', location: null, hard: false }],
      slots: [{ id: 'p1', task_id: 't1', title: '习题', start_time: '22:00', end_time: '23:00', planned_mode: 'timed' as const, minutes: 60, due_date: null, shift_count: 0, state: 'ready' as const, has_log: false, done: false }],
      report: { confirmed_at: null, pending_cnt: 1 },
    });
    expect(rs.items.map(x => x.kind)).toEqual(['before_routine', 'plan_start', 'day_close']);
  });
});

describe('文案硬闸', () => {
  it('每条命中提醒的文案都过可读性检查，动作都在白名单', () => {
    const rs = run({
      now: '21:35',
      instances: [{ routine_id: 'r1', title: '高等数学 B 习题课（补），A302 教室', start_time: '21:44', end_time: '22:30', location: 'A302', hard: true }],
      slots: [{ id: 'p1', task_id: 't1', title: '数据结构第七章课后习题第 1-6 题', start_time: '20:00', end_time: '21:30', planned_mode: 'timed' as const, minutes: 90, due_date: '2026-11-21', shift_count: 5, state: 'ready' as const, has_log: false, done: false }],
      vague: Array.from({ length: 4 }, (_, i) => ({ id: 'v' + i, title: 'x', age_days: 30, concreteness: 25 })),
      report: { confirmed_at: null, pending_cnt: 7 },
      insights: [{ id: 'i1', headline: '你说 40 分钟的事，平均做了 60 分钟', action_id: 'estimate.calib', severity: 'warn' as const }],
      is_week_end: true,
    });
    expect(rs.items.length).toBeGreaterThan(4);
    for (const d of rs.items) expect(gateReminder(d.text, d.actions)).toBeNull();
  });
  it('超长的标题被截断，而不是把句子撑破', () => {
    const d = pick(run({
      now: '21:35',
      slots: [{ id: 'p1', task_id: 't1', title: '数据结构第七章课后习题第 1-6 题还要写实验报告', start_time: '21:00', end_time: '22:00', planned_mode: 'timed' as const, minutes: 60, due_date: null, shift_count: 0, state: 'ready' as const, has_log: false, done: false }],
    }).items, 'plan_start')[0];
    expect(d.text.length).toBeLessThanOrEqual(26);
    expect(d.text).toContain('…');
  });
  it('术语、超长、动作不在白名单、动作数量超范围都拒收', () => {
    expect(gateReminder('你的 adherence 只有 40%', ['timer.one'])).toBe('jargon:adherence');
    expect(gateReminder('这条提醒的文案写得比一句话长得多，已经超出了顶部细条能放下的长度', ['timer.one'])).toBe('too_long');
    expect(gateReminder('去干点什么', ['do.everything'])).toBe('unknown_action:do.everything');
    expect(gateReminder('去干点什么', [])).toBe('bad_actions');
    expect(gateReminder('去干点什么', ['timer.one', 'task.split', 'task.drop'])).toBe('bad_actions');
    expect(REMINDER_ACTIONS['view.report']).toBeTruthy();
    expect(REMINDER_ACTIONS['settle.day']).toBeTruthy();
  });
});

describe('具象度不够时的措辞', () => {
  it('concreteness<50 → 换成「细节还少，先拆小」，只给拆小这一个动作', () => {
    const d: ReminderDraft = {
      rule_id: 'plan_start:p1', kind: 'plan_start', at: '10:03', text: '该做「考研英语」了',
      actions: ['timer.one', 'task.tomorrow'], task_id: 't1', plan_slot_id: 'p1', priority: 80, merged: [],
    };
    expect(softenForVague(d, { title: '考研英语', concreteness: 75 })).toBe(d);
    const soft = softenForVague(d, { title: '考研英语', concreteness: 40 });
    expect(soft.text).toBe('「考研英语」细节还少，先拆小');
    expect(soft.actions).toEqual(['task.split']);
    expect(gateReminder(soft.text, soft.actions)).toBeNull();
  });
});
