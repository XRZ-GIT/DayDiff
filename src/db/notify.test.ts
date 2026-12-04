// M6 提醒的落库自证（PRD §4.6 实现要点 + design P5）：跑在真种子上，时刻用注入的 now。
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { addDays, rangeDates, weekStart } from '../core/date';
import { installKb, type KbJson } from '../kb/loader';
import { all, get, put, settingSet } from './db';
import { DEMO_TODAY, seedDemo } from './demo';
import { settleDay } from './diff';
import { runWindow, windowFor } from './insight';
import {
  ackReminder, deferPlanCheck, deferredPlanChecks, ensureReminders, listFires, openReminders, reminderCtxFor, scanReminders, silenceReminder, topBar, wakeReminder,
} from './notify';

const kb = JSON.parse(readFileSync(new URL('../../docs/kb/dist/kb.json', import.meta.url), 'utf8')) as KbJson;
const WEEK = windowFor('week', addDays(weekStart(DEMO_TODAY), -1));

async function setup() {
  const { clearAll, transact } = await import('./db');
  await clearAll();
  await seedDemo(true);
  await installKb(true, kb);
  // 结账只由用户触发：昨天及以前都结过，今天还开着（日终提醒的前提）
  for (const d of rangeDates('2026-11-01', addDays(DEMO_TODAY, -1))) await settleDay(d, { confirm: true });
  await settleDay(DEMO_TODAY, { confirm: false });
  await transact(['reminder_fire'], 'readwrite', tx => tx.objectStore('reminder_fire').clear());
  await ensureReminders();
}

beforeAll(setup);

describe('规则登记', () => {
  it('七条规则都登记上：默认开启、通道只有站内', async () => {
    await ensureReminders();
    const rows = await all('reminder');
    expect(rows.length).toBeGreaterThanOrEqual(7);

    for (const r of rows) {
      expect(r.enabled).toBe(1);
      expect(r.channel).toBe('inbox');               // Web Push 已砍（design §10），真相源只有站内
    }
    expect((await get('reminder', 'before_routine'))?.lead_min).toBe(10);
  });

  it('再登记一次不覆盖用户改过的开关', async () => {
    await silenceReminder('vague_pile');
    expect(await ensureReminders()).toBe(0);
    expect((await get('reminder', 'vague_pile'))?.enabled).toBe(0);
    await wakeReminder('vague_pile');
  });
});

describe('凑输入', () => {
  it('底图按周期展开成今天的实例，课与会被判成硬约', async () => {
    const ctx = await reminderCtxFor(DEMO_TODAY, '08:00');
    expect(ctx.instances!.length).toBeGreaterThan(0);
    expect(ctx.instances!.some(i => i.hard)).toBe(true);
    expect(ctx.instances!.every(i => i.start_time && i.routine_id)).toBe(true);
    expect(ctx.settings!.daily_cap).toBe(8);
  });

  it('计划块只留有事务的那些，底图格交给 before_routine', async () => {
    const ctx = await reminderCtxFor(DEMO_TODAY, '08:00');
    expect(ctx.slots!.length).toBeGreaterThan(0);
    expect(ctx.slots!.every(s => s.task_id)).toBe(true);
    expect(ctx.slots!.every(s => !s.done || s.has_log));     // 判了完成的必然有记录撑着
  });

  it('没说清的那几件带上了压了几天', async () => {
    const ctx = await reminderCtxFor(DEMO_TODAY, '08:00');
    expect(ctx.vague!.length).toBeGreaterThan(0);
    expect(ctx.vague!.every(v => v.age_days >= 0)).toBe(true);
  });

  it('没结账的今天：report 里 confirmed_at 为空，待判条数进 pending_cnt', async () => {
    const ctx = await reminderCtxFor(DEMO_TODAY, '08:00');
    expect(ctx.report!.confirmed_at).toBeNull();
    expect(ctx.report!.pending_cnt).toBeGreaterThan(0);
  });
});

describe('按时刻发（PRD §4.6）', () => {
  it('早上不催结账，夜间结束的计划不重复发开始提醒', async () => {
    const morning = await scanReminders(DEMO_TODAY, '08:00');
    expect(morning.items.filter(i => i.kind === 'day_close')).toHaveLength(0);
    const night = await scanReminders(DEMO_TODAY, '21:45');
    expect(night.items.filter(i => i.kind === 'plan_start')).toHaveLength(0);
    expect(night.items.some(i => i.kind === 'day_close' && i.text.includes('没对账'))).toBe(true);
  });

  it('21:30 之前不催结账', async () => {
    const r = await scanReminders(DEMO_TODAY, '21:00');
    expect(r.items.filter(i => i.kind === 'day_close')).toHaveLength(0);
  });

  it('同一格计划块被两条规则命中 → 合并成一条并留痕', async () => {
    const r = await scanReminders(DEMO_TODAY, '20:10');
    const ps = r.items.filter(i => i.kind === 'plan_start');
    expect(ps.length).toBeGreaterThan(0);
    const merged = ps.find(i => i.merged.includes('overdue_shift'));
    expect(merged).toBeTruthy();                     // 今天到期的高数作业：该开始 + 到期，只说一次
    expect(r.items.filter(i => i.task_id === merged!.task_id)).toHaveLength(1);
  });

  it('周报只在周日 20:00 之后发', async () => {
    const sunday = addDays(weekStart(DEMO_TODAY, true), 6);
    expect((await scanReminders(sunday, '20:30')).items.some(i => i.kind === 'week_report')).toBe(true);
    expect((await scanReminders(sunday, '19:00')).items.filter(i => i.kind === 'week_report')).toHaveLength(0);
    expect((await scanReminders(DEMO_TODAY, '20:30')).items.filter(i => i.kind === 'week_report')).toHaveLength(0);
  });
});

describe('幂等（reminder_fire 主键）', () => {
  it('同一时刻扫两遍：一行都不许多，fired_at 保持首次', async () => {
    await setup();                                           // 前面的用例已经记过一批火，先清干净
    const first = await scanReminders(DEMO_TODAY, '15:20');
    expect(first.items.length).toBeGreaterThan(0);
    expect(first.fresh).toBe(first.items.length);
    const before = await listFires(DEMO_TODAY);
    const again = await scanReminders(DEMO_TODAY, '15:20');
    expect(again.fresh).toBe(0);
    expect(again.items.map(i => i.rule_id).sort()).toEqual(first.items.map(i => i.rule_id).sort());
    expect(await listFires(DEMO_TODAY)).toEqual(before);
    expect(again.items[0].fired_at).toBe(first.items[0].fired_at);
  });

  it('换个时间点扫：新命中的规则才补记，老规则不重复', async () => {
    const a = await scanReminders(DEMO_TODAY, '08:00');
    const b = await scanReminders(DEMO_TODAY, '21:45');
    const ka = new Set(a.items.map(i => i.rule_id));
    expect(b.items.filter(i => !ka.has(i.rule_id)).length).toBeGreaterThan(0);
    expect(b.items.filter(i => ka.has(i.rule_id)).every(i => i.fired_at === a.items.find(x => x.rule_id === i.rule_id)!.fired_at)).toBe(true);
  });
});

describe('逐条处置与整条静默（design §2）', () => {
  it('留到结账只处置提醒，保留待判并支持撤销', async () => {
    const { planNewTask } = await import('./task');
    const date = '2029-04-16';
    const slot = (await planNewTask({ title: '确认租赁协议' }, date, { start_time: '10:00', end_time: '16:00' })).slot!;
    const id = 'plan_start:' + slot.id;
    const start = async () => (await openReminders(date, '15:00')).some(item => item.rule_id === id);
    expect(await start()).toBe(true);
    const revert = await deferPlanCheck(date, slot.id);
    const duplicate = await deferPlanCheck(date, slot.id);
    await duplicate();
    expect(await deferredPlanChecks(date)).toEqual(new Set([slot.id]));
    expect(await get('outcome', slot.id)).toBeUndefined();
    expect(await start()).toBe(false);
    await revert();
    expect(await deferredPlanChecks(date)).toEqual(new Set());
    expect(await start()).toBe(true);
  });

  it('ack 只关掉那一条，其余按优先级顶上', async () => {
    const r = await scanReminders(DEMO_TODAY, '21:45');
    expect(r.items.length).toBeGreaterThan(1);
    const bar = await topBar(DEMO_TODAY, '21:45');
    expect(bar!.rule_id).toBe(r.items[0].rule_id);
    await ackReminder(r.items[0].rule_id, DEMO_TODAY);
    const open = await openReminders(DEMO_TODAY, '21:45');
    expect(open.some(i => i.rule_id === r.items[0].rule_id)).toBe(false);
    expect((await topBar(DEMO_TODAY, '21:45'))!.rule_id).toBe(open[0].rule_id);
    expect(open.length).toBe(r.items.length - 1);
  });

  it('silence 之后该规则一条不发，wake 之后恢复', async () => {
    await silenceReminder('plan_start');
    const off = await scanReminders(DEMO_TODAY, '20:10');
    expect(off.items.filter(i => i.kind === 'plan_start')).toHaveLength(0);
    expect(off.skipped).toContainEqual({ kind: 'plan_start', why: 'off' });
    await wakeReminder('plan_start');
    expect((await scanReminders(DEMO_TODAY, '20:10')).items.some(i => i.kind === 'plan_start')).toBe(true);
  });

  it('日预算改小后超出的折成摘要，不是悄悄丢掉', async () => {
    await settingSet('remind_daily_cap', '2');
    const r = await scanReminders(DEMO_TODAY, '21:45');
    const kinds = r.items.map(i => i.kind);
    expect(kinds.filter(k => k !== 'overflow')).toHaveLength(2);
    expect(kinds).toContain('overflow');
    expect(r.dropped).toBeGreaterThan(0);
    await settingSet('remind_daily_cap', '8');
  });
});

describe('结论进提醒中心', () => {
  it('未投递的周结论会进列表，进过一次就标 delivered_at 不再重推', async () => {
    await setup();
    const run = await runWindow('week', WEEK.start, WEEK.end);
    expect(run.rows.length).toBeGreaterThan(0);
    expect(run.rows.every(r => r.delivered_at === null)).toBe(true);
    const r = await scanReminders(DEMO_TODAY, '09:00');
    const ins = r.items.filter(i => i.kind === 'insight');
    expect(ins.length).toBeGreaterThan(0);
    for (const i of ins) expect((await get('insight', i.rule_id.slice('insight:'.length)))!.delivered_at).not.toBeNull();
    expect((await scanReminders(DEMO_TODAY, '09:00')).items.filter(i => i.kind === 'insight')).toHaveLength(0);
  });
});

describe('具象度不够时换措辞（PRD §4.7）', () => {
  it('concreteness<50 的计划块，催办变成「细节还少，先拆小」', async () => {
    const t = {
      id: 'tv1', title: '准备复试', notes: null, state: 'ready' as const, concreteness: 40,
      deliverable: null, first_step: null, estimate_min: 90, due_date: null, routine_id: null, parent_id: null,
      origin: 'manual' as const, shift_count: 0, aspect: 'study/exam', verb_class: 'study' as const, text_fp: null,
      entity: null, created_at: '2026-11-20T00:00:00Z', updated_at: '2026-11-20T00:00:00Z',
    };
    const { asSlot } = await import('./db');
    await put('task', t);
    await put('plan_slot', asSlot({
      id: 'pv1', date: DEMO_TODAY, task_id: t.id, routine_id: null, start_time: '11:00', end_time: '12:30',
      planned_mode: 'timed', due_hint: null, minutes: 90, source: 'manual', confirmed: 0,
      created_at: '2026-11-24T00:00:00Z', updated_at: '2026-11-24T00:00:00Z',
    }));
    const r = await scanReminders(DEMO_TODAY, '11:20');
    const d = r.items.find(i => i.plan_slot_id === 'pv1' && i.kind === 'plan_start');
    expect(d).toBeTruthy();
    expect(d!.text).toBe('「准备复试」细节还少，先拆小');
    expect(d!.actions).toEqual(['task.split']);
  });
});
