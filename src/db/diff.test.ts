// 结账与指标物化的落库自证：跑在真种子数据上，不在内存夹具里（夹具归 reconcile.test.ts）。
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addDays, rangeDates, weekStart } from '../core/date';
import type { PlanSlotRow, RoutineCategory, RoutineRow, TaskRow } from '../types';
import { all, asSlot, clearAll, count, del, get, put, slotUqKey } from './db';
import { DEMO_TODAY, seedDemo } from './demo';
import {
  auditAccounts, clearRuling, loadDay, materializeBucket, openLoops, pendingRulings, previewDay, readDayReport, reportItems,
  recomputeConfirmedDays, ruleOutcome, settleDay, stalledBoard,
} from './diff';
import { windowData } from './insight';

const Y = addDays(DEMO_TODAY, -1);   // 种子里那 5 条「已计划无记录」的一天

beforeAll(async () => {
  await clearAll();
  await seedDemo(true);
});

describe('结账落库', () => {
  it('写 diff_report + 日桶 + aspect 行，version 随重算自增', async () => {
    const first = await settleDay(DEMO_TODAY, { confirm: true });
    expect(first.report.version).toBe(1);
    expect(first.report.confirmed_at).not.toBeNull();
    expect(first.accountsBroken).toBe(false);

    const stored = await readDayReport(DEMO_TODAY);
    expect(stored?.date).toBe(DEMO_TODAY);
    const parsed = reportItems(stored!);
    expect(parsed.items.length).toBe(first.result.items.length);
    expect(parsed.metrics.score).toBe(first.result.metrics.score);

    const bucket = await get('metric_bucket', ['day', DEMO_TODAY]);
    expect(bucket?.planned_min).toBe(first.result.metrics.planned_min);
    // hash 是 base36 的数值，位数随值浮动：断言取值域，不断言某个恰好 12 位（那只是在赌当天的种子内容）
    expect(String(bucket?.fp_l0)).toMatch(/^[0-9a-z]{8,}$/);
    const aspects = (await all('metric_aspect')).filter(r => r.scope === 'day' && r.bucket_start === DEMO_TODAY);
    expect(aspects.length).toBeGreaterThan(0);

    const again = await settleDay(DEMO_TODAY, { confirm: false });
    expect(again.report.version).toBe(2);
    expect(again.report.confirmed_at).not.toBeNull();   // 已确认的记录不因重算而失效
    expect((await get('metric_bucket', ['day', DEMO_TODAY]))?.fp_l0).toBe(bucket?.fp_l0);  // 没动数据就不该换个指纹
  });

  it('已结账那天补记后重算，叙述不被机器改写（PRD §4.4：确认过的话归用户）', async () => {
    const day = '2026-11-18';
    const before = await settleDay(day, { confirm: true });
    const said = before.report.narrative;
    const now = new Date().toISOString();
    await put('log_entry', {
      id: 'l_extra_' + day, date: day, task_id: null, routine_id: null,
      start_time: '22:00', end_time: '22:30', minutes: 30, kind: 'work',
      note: '后来想起来补的一条', source: 'manual', confidence: 1, late_entry: 1,
      created_at: now, updated_at: now,
    });
    const after = await settleDay(day, { confirm: false });
    expect(after.report.narrative).toBe(said);
    expect(after.result.narrative).not.toBe(said);      // 现算的结果确实变了
    expect(after.report.actual_min).toBeGreaterThan(before.report.actual_min);
  });

  it('§9 闸门 0 在真种子上可复现：昨天 3 条待判置灰，判掉 3 条（含 1 条不计入）出分', async () => {
    const bundle = await loadDay(Y);
    expect(bundle.slots.filter(s => s.source === 'manual')).toHaveLength(5);

    const grey = await settleDay(Y, { confirm: false });
    expect(grey.result.metrics.unknown_cnt).toBe(3);
    expect(grey.result.metrics.excluded_cnt).toBe(1);          // 分母小字：本时段不计入 1 件
    expect(grey.result.metrics.score_gate).toBe('low_trust');
    expect(grey.result.metrics.score).toBeNull();

    const pend = pendingRulings(grey.result);
    expect(pend.length).toBeLessThanOrEqual(3);                // 追问预算：一天最多问 3 条
    const states = ['done', 'missed', 'excluded'] as const;
    for (const [k, item] of pend.entries()) {
      await ruleOutcome({ plan_slot_id: item.plan_slot_id!, task_id: item.task_id, date: Y, state: states[k] });
    }

    const lit = await settleDay(Y, { confirm: true });
    expect(lit.result.metrics.unknown_cnt).toBe(0);
    expect(lit.result.metrics.excluded_cnt).toBe(2);
    expect(lit.result.metrics.score_gate).toBe('ok');
    expect(lit.result.metrics.score).not.toBeNull();
    expect(lit.result.narrative).toContain('2 件你判定不计入');

    const prior = await get('outcome_prior', 'forget_rate');
    expect(prior?.value).toBeCloseTo(1 / 8, 6);                 // 无实录的 8 条做了/没做裁定中，1 条补确认做了
  });
});


describe('指标桶、守恒与榜单', () => {
  it('fp_l0 没变的周桶直接沿用旧行，数据一动就重算', async () => {
    const ws = weekStart(Y);
    for (const d of rangeDates(ws, Y)) await settleDay(d, { confirm: true });
    const first = await materializeBucket('week', ws);
    expect(first.row).not.toBeNull();
    const again = await materializeBucket('week', ws);
    expect(again.stale).toBe(false);
    expect(again.row?.computed_at).toBe(first.row?.computed_at);

    const now = new Date().toISOString();
    await put('log_entry', {
      id: 'l_touch', date: Y, task_id: null, routine_id: null,
      start_time: '23:00', end_time: '23:15', minutes: 15, kind: 'break',
      note: '睡前刷了会儿手机', source: 'manual', confidence: 1, late_entry: 1, created_at: now, updated_at: now,
    });
    await settleDay(Y, { confirm: false });
    const third = await materializeBucket('week', ws);
    expect(third.row?.computed_at).not.toBe(first.row?.computed_at);
  });

  it('四条守恒在种子 12 天上全部为 0（design §9「桶账对得上」）', async () => {
    const dates = rangeDates(addDays(DEMO_TODAY, -11), DEMO_TODAY);
    const bad: string[] = [];
    for (const d of dates) {
      const a = await auditAccounts(d);
      if (!a.ok) bad.push(d + ' ' + JSON.stringify(a.check));
      // 平账的那天，四行都不许带红：上色判据必须是差值本身，不是行文案里有没有「= 0」
      if (a.rows.some(r => !r.ok)) bad.push(d + ' 有行标红 ' + JSON.stringify(a.rows.map(r => [r.text, r.ok])));
    }
    expect(bad).toEqual([]);
  });

  it('「一直没完成」榜第一名是竞赛报名材料：3 击路径有落点', async () => {
    const from = addDays(DEMO_TODAY, -20);
    for (const d of rangeDates(from, DEMO_TODAY)) await settleDay(d, { confirm: false });
    const board = await stalledBoard(from, DEMO_TODAY);
    expect(board.length).toBeGreaterThan(0);
    expect(board[0].title).toContain('竞赛报名');
    expect(board[0].shift_count).toBe(2);
    expect(board[0].times).toBeGreaterThanOrEqual(2);
    expect(board.every(r => r.times > 0 && r.missed_min > 0)).toBe(true);
  });

  it('aspect 桶按顶层切，未归类单列成一格', async () => {
    const rows = (await all('metric_aspect')).filter(r => r.scope === 'day' && r.bucket_start === Y);
    expect(rows.length).toBeGreaterThan(0);
    expect(new Set(rows.map(r => r.aspect)).has('study')).toBe(true);
    // 约同学打球是 social：它进 aspect 桶，但不进完成率（见 reconcile 的用例）
    expect(rows.some(r => r.aspect === 'social' && r.planned_min > 0)).toBe(true);
  });

  it('previewDay 不落库，reportItems 与 metrics_json 同源', async () => {
    const before = await count('diff_report');
    await previewDay(Y);
    expect(await count('diff_report')).toBe(before);
    const rep = await readDayReport(Y);
    expect(rep).toBeDefined();
    const { metrics, items } = reportItems(rep!);
    expect(metrics.planned_min).toBe(rep!.planned_min);          // 报告列与 metrics_json 不许分叉
    expect(items.reduce((s, i) => s + i.planned_min, 0) - metrics.excluded_min).toBe(rep!.planned_min);
  });

  it('底图格现算补齐：种子里没写死的日期也能展开出格子', async () => {
    const future = addDays(DEMO_TODAY, 2);   // 种子的近三天计划走到 +2；+3 起只剩底图，正好验「没落库也画得出来」
    const bundle = await loadDay(future);
    const manual = bundle.slots.filter(s => s.source === 'manual');
    const live = bundle.baselineSlots;
    expect(manual.length).toBeGreaterThan(0);
    // 未来的底图不落库，靠 live 现算；同一天不重复计格子
    expect(new Set(bundle.slots.map(s => slotUqKey(s))).size).toBe(bundle.slots.length);
    expect(live.every(s => s.date === future)).toBe(true);
  });

  it('撤销裁定回到推断结果，不留下用户痕迹', async () => {
    const bundle = await loadDay(Y);
    const target = bundle.slots.find(s => s.source === 'manual')!;
    await ruleOutcome({ plan_slot_id: target.id, task_id: target.task_id, date: Y, state: 'done' });
    const ruled = await previewDay(Y);
    expect(ruled.items.find(i => i.plan_slot_id === target.id)?.reason).toContain('已由你判定');
    await clearRuling(target.id);
    const back = await previewDay(Y);
    const item = back.items.find(i => i.plan_slot_id === target.id)!;
    expect(item.reason).not.toContain('已由你判定');
    expect(await get('outcome', target.id)).toBeUndefined();
  });
});

describe('欠着要处理的那批（用户 11-26：缺少没做完事的处理方式）', () => {
  const L = DEMO_TODAY;
  const two = addDays(L, -2);
  beforeAll(async () => { await del('diff_report', two); });
  const trow = (id: string, title: string, o: Partial<TaskRow> = {}): TaskRow => ({
    id, title, notes: null, state: 'ready', concreteness: 60, deliverable: null, first_step: null,
    estimate_min: 40, due_date: null, routine_id: null, parent_id: null, origin: 'manual', shift_count: 0,
    aspect: 'study', verb_class: null, text_fp: null, entity: null, created_at: 't', updated_at: 't', ...o,
  });
  const prow = (id: string, date: string, task_id: string | null, o: Partial<PlanSlotRow> = {}): PlanSlotRow => ({
    id, date, task_id, routine_id: null, start_time: null, end_time: null, planned_mode: 'list',
    due_hint: null, minutes: 40, source: 'manual', confirmed: 0, created_at: 't', updated_at: 't', ...o,
  });

  // 不清库：只往种子里加自己这几行，测完删掉——后面还有 describe 要用同一份数据
  afterAll(async () => {
    for (const id of ['t_a', 't_b', 't_c', 't_d', 't_e', 't_f', 't_g', 't_h', 't_old']) await del('task', id);
    for (const id of ['p_a', 'p_b', 'p_c', 'p_base', 'p_habit', 'p_old']) await del('plan_slot', id);
    for (const id of ['r_class', 'r_habit']) await del('routine', id);
    await del('log_entry', 'l_b');
  });

  it('过去日子排了又没记录就算欠着，那天有记录的不算', async () => {
    await put('task', trow('t_a', '写实验报告'));
    await put('plan_slot', asSlot(prow('p_a', two, 't_a')));
    await put('task', trow('t_b', '交表格'));
    await put('plan_slot', asSlot(prow('p_b', two, 't_b')));
    await put('log_entry', {
      id: 'l_b', date: two, task_id: 't_b', routine_id: null, start_time: null, end_time: null,
      minutes: 20, kind: 'work', note: '交了', source: 'manual', confidence: 1, late_entry: 1, created_at: 't', updated_at: 't',
    });
    const rows = await openLoops(L, 99);
    expect([rows.find(r => r.task_id === 't_a')?.status, rows.find(r => r.task_id === 't_a')?.date]).toEqual(['unsettled', two]);
    expect(rows.some(r => r.task_id === 't_b')).toBe(false);
  });

  it('判过的按判定走：done 不算欠，missed 标成没做成', async () => {
    await put('task', trow('t_c', '组会汇报'));
    await put('plan_slot', asSlot(prow('p_c', two, 't_c')));
    await ruleOutcome({ plan_slot_id: 'p_c', task_id: 't_c', date: two, state: 'done' });
    expect((await openLoops(L, 99)).some(r => r.task_id === 't_c')).toBe(false);
    await clearRuling('p_c');
    await ruleOutcome({ plan_slot_id: 'p_c', task_id: 't_c', date: two, state: 'missed' });
    expect((await openLoops(L, 99)).find(r => r.task_id === 't_c')?.status).toBe('missed');
    await clearRuling('p_c');
  });

  it('从没排过的事务进列表，格子是空的', async () => {
    await put('task', trow('t_d', '换宿舍钥匙'));
    const d = (await openLoops(L, 99)).find(r => r.task_id === 't_d');
    expect([d?.status, d?.slot_id]).toEqual(['never', null]);
  });

  it('这两天要办的排最前：过期先于到期，到期先于没排过', async () => {
    await put('task', trow('t_e', '报销单', { due_date: addDays(L, -1) }));
    await put('task', trow('t_f', '填选课', { due_date: addDays(L, 1) }));
    const rows = await openLoops(L, 99);
    const ids = rows.map(r => r.task_id);
    expect([rows.find(r => r.task_id === 't_e')?.status, rows.find(r => r.task_id === 't_f')?.status]).toEqual(['overdue', 'due']);
    expect(ids.indexOf('t_e')).toBeLessThan(ids.indexOf('t_f'));
    expect(ids.indexOf('t_f')).toBeLessThan(ids.indexOf('t_d'));
  });

  it('底图格子与自主日常都不占这一列（前者没欠账，后者天天回来）', async () => {
    const rrow = (id: string, title: string, category: RoutineCategory): RoutineRow => ({
      id, title, category, location: null, weekdays: [1, 2, 3, 4, 5], week_parity: 'all', rrule: null,
      start_time: '08:00', end_time: '09:00', start_date: null, end_date: null, cancel_dates: [], move_dates: {},
      overrides: {}, color: null, locked: 0, preset_id: null, source: 'manual', external_id: null,
      archived_at: null, created_at: 't', updated_at: 't',
    });
    await put('routine', rrow('r_class', '高数 B', 'class'));
    await put('routine', rrow('r_habit', '健身', 'habit'));
    await put('task', trow('t_g', '去上课'));
    await put('plan_slot', asSlot(prow('p_base', two, 't_g', { source: 'routine', routine_id: 'r_class' })));
    await put('task', trow('t_h', '健身'));
    await put('plan_slot', asSlot(prow('p_habit', two, 't_h', { source: 'routine', routine_id: 'r_habit' })));
    const rows = await openLoops(L, 99);
    expect(rows.some(r => r.slot_id === 'p_base')).toBe(false);
    expect(rows.some(r => r.slot_id === 'p_habit')).toBe(false);   // 自主日常去 对账/报告 说，不占「要办的」这列
  });

  it('很久以前仍没结账的格子也在这儿', async () => {
    const oldDate = addDays(L, -400);
    await put('task', trow('t_old', '补交实验报告'));
    await put('plan_slot', asSlot(prow('p_old', oldDate, 't_old')));
    const rows = await openLoops(L, 99);
    const old = rows.find(r => r.slot_id === 'p_old');
    expect([old?.status, old?.date]).toEqual(['unsettled', oldDate]);
  });

  it('已结账的未定时间事项只在明确没做时列为欠账', async () => {
    const earlier = '2025-11-01';
    const t = trow('t_closed', '填回访表', { estimate_min: null });
    const slot = prow('p_closed', earlier, t.id, { minutes: null });
    await put('task', t);
    await put('plan_slot', asSlot(slot));
    const first = await settleDay(earlier, { confirm: true });
    expect(first.result.items.find(i => i.plan_slot_id === slot.id)?.bucket).toBe('unknown');
    expect((await openLoops(L, 200)).some(r => r.slot_id === slot.id)).toBe(false);

    await ruleOutcome({ plan_slot_id: slot.id, task_id: t.id, date: earlier, state: 'missed' });
    expect((await openLoops(L, 200)).find(r => r.slot_id === slot.id)?.status).toBe('missed');
    await ruleOutcome({ plan_slot_id: slot.id, task_id: t.id, date: earlier, state: 'done' });
    expect((await openLoops(L, 200)).some(r => r.slot_id === slot.id)).toBe(false);
    expect(await readDayReport(earlier)).toMatchObject({ needs_recompute: true, confirmed_at: first.report.confirmed_at });
    const scope = await windowData('day', earlier, earlier);
    expect([scope.stat.item_rate, scope.changed_dates]).toEqual([null, [earlier]]);
    expect(await recomputeConfirmedDays(earlier, earlier)).toBe(1);
    const refreshed = await windowData('day', earlier, earlier);
    expect([refreshed.stat.item_rate, refreshed.changed_dates]).toEqual([1, []]);
    expect((await readDayReport(earlier))?.confirmed_at).toBe(first.report.confirmed_at);

    // 旧版本能删掉已结的计划。剩下的事务也不能当成「从没排过」。
    await del('plan_slot', slot.id);
    expect((await openLoops(L, 200)).some(r => r.task_id === t.id)).toBe(false);
  });
});
