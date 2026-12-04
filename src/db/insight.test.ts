// 探测器落库层的自证：跑在真种子上（analytics §5 去重、§10 节律、§10.1 追问预算）。
// 判据本身在 src/core/detect.test.ts，这里只管「跑过、写过、写过就不许再算第二遍」。
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import type { InsightCandidate } from '../core/detect';
import { gateSix } from '../core/detect';
import { addDays, rangeDates, weekStart } from '../core/date';
import { installKb, type KbJson } from '../kb/loader';
import { all, asSlot, clearAll, count, get, put, transact } from './db';
import { DEMO_TODAY, seedDemo } from './demo';
import { previewDay, settleDay } from './diff';
import {
  ASK_BUDGET, dayAsks, ensureAnalysis, ensureDetectors, fpL1, listInsights, rescueAsks, runWindow, windowData, windowFor, writeInsight,
} from './insight';

const kb = JSON.parse(readFileSync(new URL('../../docs/kb/dist/kb.json', import.meta.url), 'utf8')) as KbJson;

const Y = addDays(DEMO_TODAY, -1);
/** 上一个完整周：本周（11-23 起）只有两天数据，留给冷启动用例 */
const WEEK = windowFor('week', addDays(weekStart(DEMO_TODAY), -1));
const CUR = windowFor('week', DEMO_TODAY, DEMO_TODAY);
const clearInsights = () => transact(['insight', 'analysis_state'], 'readwrite', tx => tx.objectStore('insight').clear());

/** 探测器要读日报告，先按节律把该结账的日子结掉（§10：结账只由用户触发，这里模拟连续点「结账」） */
async function settleThrough(from: string, to: string) {
  for (const d of rangeDates(from, to)) await settleDay(d, { confirm: true });
}

async function seedAndSettle(through: string) {
  await clearAll();
  await seedDemo(true);
  await installKb(true, kb);                       // S1 的方面名要从 kb 类目树取，不能把 aspect id 印给用户
  await settleThrough('2026-11-01', through);
  await ensureDetectors();
}

/** 结账只由用户触发：默认场景是「昨天及以前都结过，今天还开着」 */
async function setupSeeded() {
  await seedAndSettle(Y);
  await settleDay(DEMO_TODAY, { confirm: false });
}

beforeAll(setupSeeded);

describe('detector 登记表', () => {
  it('首发启用 6 条，§1.3 的实验池登记但关掉', async () => {
    const rows = await all('detector');
    expect(rows.filter(r => r.enabled === 1).map(r => r.id).sort()).toEqual(['S0', 'S1', 'S2', 'S3', 'S4', 'S5']);
    const off = rows.filter(r => r.enabled === 0).map(r => r.id);
    expect(off).toContain('D2');
    expect(off).toContain('C1');
    expect(off.length).toBe(13);
    for (const r of rows.filter(x => x.enabled === 1)) expect(JSON.parse(r.params_json)).toBeTruthy();
  });

  it('再登记一次不覆盖已有行：阈值与静默状态是用户改过的既有事实', async () => {
    await put('detector', { id: 'S4', enabled: 0, params_json: '{"slice_n":8}', version: 2, silenced_until: null });
    expect(await ensureDetectors()).toBe(0);
    const s4 = await get('detector', 'S4');
    expect(s4?.version).toBe(2);
    expect(s4?.enabled).toBe(0);
    await put('detector', { id: 'S4', enabled: 1, params_json: '{"slice_n":5,"high":1.3,"low":0.75,"quantize":0.1,"topk":1}', version: 1, silenced_until: null });
  });
});

describe('窗口聚合', () => {
  it('周/月/年的窗口边界，今天之前的那一截才进分析', () => {
    expect(windowFor('day', DEMO_TODAY)).toEqual({ start: DEMO_TODAY, end: DEMO_TODAY });
    expect(weekStart('2026-11-22')).toBe(WEEK.start);
    expect(CUR.end).toBe(DEMO_TODAY);                        // 本周还没过完：截到今天
    expect(CUR.start).toBe(Y);
    expect(windowFor('month', '2026-11-24')).toEqual({ start: '2026-11-01', end: '2026-11-30' });
    expect(windowFor('year', '2026-11-24', DEMO_TODAY).end).toBe(DEMO_TODAY);
  });

  it('只有结过账的日子参与分析：今天还开着的那几格不许算进任何窗口', async () => {
    const live = await previewDay(DEMO_TODAY);
    expect(live.metrics.planned_cnt).toBeGreaterThan(0);          // 今天确实有计划
    const d = await windowData('day', DEMO_TODAY, DEMO_TODAY);
    expect(d.stat.planned_min).toBe(0);                           // 但没结账 → 分析看不到
    expect(d.stat.unknown_cnt).toBe(0);
  });

  it('周窗口的桶与明细同源：探测器读的明细加起来就是 S0 读的那只桶', async () => {
    const r = await runWindow('week', WEEK.start, WEEK.end);
    expect(r.warm).toBe(true);
    const days = await Promise.all(rangeDates(WEEK.start, WEEK.end).map(d => get('metric_bucket', ['day', d])));
    const sum = days.filter(Boolean).reduce((s, b) => s + b!.planned_min, 0);
    const data = await windowData('week', WEEK.start, WEEK.end);
    expect(data.stat.planned_min).toBe(sum);
    expect(data.stat.planned_cnt).toBe(days.filter(Boolean).reduce((s, b) => s + b!.planned_cnt, 0));
    expect(data.stat.days).toBe(7);
    expect(r.rows.map(x => x.rule_id)).toEqual(['S4']);           // 这周够格的只有估时偏低
    for (const row of r.rows) expect(gateSix(row.headline, row.action_id)).toBeNull();
  });
});

describe('结论落库与去重（analytics §5）', () => {
  it('同一窗口跑两次只多一行都不许有：撞 UNIQUE 就是复用', async () => {
    await clearInsights();
    const first = await runWindow('week', WEEK.start, WEEK.end);
    const before = await count('insight');
    expect(first.rows.length).toBeGreaterThan(0);
    expect(first.fresh).toBe(first.rows.length);
    const again = await runWindow('week', WEEK.start, WEEK.end);
    expect(again.fresh).toBe(0);
    expect(again.reused).toBe(first.rows.length);
    expect(await count('insight')).toBe(before);
    expect(again.rows.map(r => r.id).sort()).toEqual(first.rows.map(r => r.id).sort());
  });

  it('游标覆盖到窗口末尾且桶没变 → ensureAnalysis 一行都不重算', async () => {
    const state = await get('analysis_state', 'week');
    expect(state?.analyzed_through).toBe(WEEK.end);
    const before = await all('insight');
    const cached = await ensureAnalysis('week', WEEK.end);
    expect(cached.fresh).toBe(0);
    expect(cached.rows.length).toBeGreaterThan(0);
    expect(await all('insight')).toEqual(before);   // 只读缓存：连 created_at 都不许变
  });

  it('fp_l1 只看量化后的桶：补记 3 分钟不换文案，改判一条证据就换', () => {
    const base: InsightCandidate = {
      rule_id: 'S1', scope: 'week', window_start: WEEK.start, window_end: WEEK.end,
      verdict: 'aspect_weak', severity: 'warn', headline: '学习只做成了 33%', reason: 'x',
      action_id: 'task.list_aspect', metrics: { planned_min: 600, gap_pp: 29, adherence: 0.333, n: 6 },
      evidence_ids: ['p1', 'p2'], gate_fail: null,
    };
    const drift = { ...base, metrics: { ...base.metrics, planned_min: 603 } };
    const real = { ...base, metrics: { ...base.metrics, planned_min: 640 } };
    expect(fpL1(drift, 1)).toBe(fpL1(base, 1));
    expect(fpL1(real, 1)).not.toBe(fpL1(base, 1));
    expect(fpL1({ ...base, evidence_ids: ['p2', 'p1'] }, 1)).toBe(fpL1(base, 1));
    expect(fpL1({ ...base, evidence_ids: ['p1', 'p2', 'p3'] }, 1)).not.toBe(fpL1(base, 1));
    expect(fpL1(base, 2)).not.toBe(fpL1(base, 1));   // rule_ver 改了必须重算（§5 失效三条件）
  });

  it('落库的 insight 一定带证据与模板句来源，0 token', async () => {
    const c: InsightCandidate = {
      rule_id: 'S2', scope: 'week', window_start: WEEK.start, window_end: WEEK.end,
      verdict: 'task_stalled', severity: 'warn', headline: '「测试」排了 3 次，2 次没做成',
      reason: '测试用叙述', action_id: 'task.split',
      metrics: { planned_cnt: 3, missed_cnt: 2 }, evidence_ids: ['a', 'b'], gate_fail: null,
    };
    const r = await writeInsight(c, 1);
    expect(r.fresh).toBe(true);
    expect(r.row.narrative_src).toBe('template');
    expect(r.row.tokens_in).toBe(0);
    expect(JSON.parse(r.row.evidence_json)).toEqual(['a', 'b']);
    const again = await writeInsight(c, 1);
    expect(again.fresh).toBe(false);
    expect(again.row.id).toBe(r.row.id);
  });
});

describe('追问预算（§10.1）', () => {
  it('日终最多问 3 条，按「计划时长 × 是否过 due」排序', async () => {
    expect(ASK_BUDGET).toEqual({ day: 3, rescue: 2, week: 0, month: 0, year: 0 });
    const asks = await dayAsks(Y);
    expect(asks.length).toBeGreaterThan(0);
    expect(asks.length).toBeLessThanOrEqual(ASK_BUDGET.day);
    for (let i = 1; i < asks.length; i++) expect(asks[i - 1].score).toBeGreaterThanOrEqual(asks[i].score);
    for (const a of asks) expect(a.plan_slot_id).toBeTruthy();
    // 结账页问过的日子不该再问：判掉的条目立刻退出队列
    const judged = await dayAsks(DEMO_TODAY);
    expect(judged.length).toBeLessThanOrEqual(ASK_BUDGET.day);
  });

  it('周结/月/年永不追问：预算是 0，不是「建议少问」', () => {
    expect(ASK_BUDGET.week + ASK_BUDGET.month + ASK_BUDGET.year).toBe(0);
  });

  it('T+7 回捞只捞同 entity 后来有动静的，上限 2 条', async () => {
    const mk = async (n: number) => {
      const t = {
        id: 'tx' + n, title: '回捞测试' + n, notes: null, state: 'ready' as const, concreteness: 100,
        deliverable: null, first_step: null, estimate_min: 90, due_date: null, routine_id: null, parent_id: null,
        origin: 'manual' as const, shift_count: 0, aspect: 'study', verb_class: 'study' as const, text_fp: null,
        entity: '回捞实体' + n, created_at: 't', updated_at: 't',
      };
      await put('task', t);
      await put('plan_slot', asSlot({
        id: 'px' + n, date: addDays(DEMO_TODAY, -6), task_id: t.id, routine_id: null, start_time: null, end_time: null,
        planned_mode: 'list', due_hint: '本周内', minutes: 90, source: 'manual', confirmed: 1,
        created_at: 't', updated_at: 't',
      }));
      // 后来有动静：同一个 entity 在昨天被记录了
      await put('task', { ...t, id: 'ty' + n, title: '回捞测试后续' + n, entity: t.entity });
      await put('log_entry', {
        id: 'lx' + n, date: Y, task_id: 'ty' + n, routine_id: null, start_time: null, end_time: null,
        minutes: 20, kind: 'work', note: null, source: 'manual', confidence: 1, late_entry: 1,
        created_at: 't', updated_at: 't',
      });
    };
    for (let i = 0; i < 4; i++) await mk(i);
    const rows = await rescueAsks(DEMO_TODAY);
    expect(rows.length).toBe(ASK_BUDGET.rescue);
    expect(rows.every(r => r.title.startsWith('回捞测试'))).toBe(true);
  });
});

describe('历史洞察是库里的行', () => {
  it('列表按窗口倒序，认领后写 delivered_at 与 ack', async () => {
    const rows = await listInsights();
    expect(rows.length).toBeGreaterThan(0);
    for (let i = 1; i < rows.length; i++) expect(rows[i - 1].window_start >= rows[i].window_start).toBe(true);
    const one = await listInsights('week');
    expect(one.every(r => r.scope === 'week')).toBe(true);
    const before = await get('insight', rows[0].id);
    expect(before?.delivered_at).toBeNull();
    const { ackInsight } = await import('./insight');
    await ackInsight(rows[0].id, 'helpful');
    const after = await get('insight', rows[0].id);
    expect(after?.ack).toBe('helpful');
    expect(after?.delivered_at).not.toBeNull();
    expect(after?.headline).toBe(before?.headline);   // 认领不改动结论本身
  });

  it('冷启动：只结了一天账的窗口不出结论，S0 说「再记几天」', async () => {
    await clearAll();
    await seedDemo(true);
    await settleDay(DEMO_TODAY, { confirm: true });
    const r = await runWindow('week', CUR.start, CUR.end);
    expect(r.warm).toBe(false);
    expect(r.rows).toHaveLength(0);
    const { s0Summary, detectAll } = await import('../core/detect');
    const { windowData } = await import('./insight');
    const data = await windowData('week', CUR.start, CUR.end);
    expect(s0Summary(data.input).cold).toBe(true);
    expect(detectAll(data.input).insights).toHaveLength(0);
    expect(detectAll(data.input).silent.length).toBeGreaterThan(0);
  });

  it('种子的整月窗口把四条结论都长出来了：坏消息与好消息同时在场', async () => {
    await setupSeeded();
    const w = windowFor('month', DEMO_TODAY, DEMO_TODAY);
    const r = await runWindow('month', w.start, w.end);
    const by = (id: string) => r.rows.filter(x => x.rule_id === id);
    expect(r.warm).toBe(true);
    // S0 是 L0 直读，不占 insight 表；S5 在「每天都记着」的种子这里不该响
    expect(new Set(r.rows.map(x => x.rule_id))).toEqual(new Set(['S1', 'S2', 'S3', 'S4']));
    expect(r.output.gate0).toBeNull();                            // 结账后 record_trust 够格，S1/S2/S4 不必闭嘴
    expect(by('S2').length).toBeGreaterThanOrEqual(2);
    expect(by('S2')[0].headline).toContain('竞赛报名材料');
    expect(JSON.parse(by('S2')[0].evidence_json).length).toBeGreaterThanOrEqual(2);
    expect(by('S3')[0].headline).toContain('数据结构第七章习题');
    expect(by('S3')[0].severity).toBe('good');
    expect(by('S4')[0].headline).toBe('你说 40 分钟的事，平均做了 60 分钟');
    expect(by('S1')[0].headline).toMatch(/[一-龥]/);              // 方面名走 kb 标签
    expect(by('S1')[0].headline).not.toMatch(/[a-z]/);           // 不把 aspect id 印给用户
    expect(r.rows.every(x => x.scope === 'month')).toBe(true);
    for (const row of r.rows) expect(gateSix(row.headline, row.action_id)).toBeNull();
  });
});
