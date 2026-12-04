// 探测器层的规则自证（analytics §1.1 六道闸门 + §3 判据表）。
// 这里全是内存夹具：落库、去重、追问预算归 src/db/insight.test.ts。
import { describe, expect, it } from 'vitest';
import type { AspectWindow, DetectInput, TaskWindow, WindowStat } from './detect';
import { ACTIONS, G, JARGON, detectAll, gateSix, s0Summary } from './detect';

const W0 = '2026-11-16', W1 = '2026-11-22';

const stat = (o: Partial<WindowStat> = {}): WindowStat => ({
  planned_min: 600, done_min: 372, missed_min: 120, unknown_min: 0,
  excluded_min: 0, excluded_cnt: 0, unplanned_min: 60,
  planned_cnt: 12, done_cnt: 7, missed_cnt: 3, unknown_cnt: 0, shift_cnt: 0,
  item_planned_cnt: 12, item_done_cnt: 8, item_own_cnt: 12, item_settled_cnt: 12, item_rate: 8 / 12, unplanned_cnt: 2, timeless_cnt: 0, timeless_min: 0,
  adherence: 0.62, record_trust: 0.94, days_with_log: 7, days: 7, unknown_ids: [], ...o,
});

const task = (id: string, o: Partial<TaskWindow> = {}): TaskWindow => ({
  task_id: id, title: '事务' + id, state: 'ready', aspect_top: 'study',
  planned_cnt: 0, done_cnt: 0, missed_cnt: 0, unknown_cnt: 0, shift_cnt: 0,
  planned_min: 0, done_min: 0, first_date: W0, last_date: W1, last_done_date: null,
  ratios: [], planned_ids: [], missed_ids: [], done_ids: [], ...o,
});

const aspect = (a: string, planned: number, done: number, n: number, o: Partial<AspectWindow> = {}): AspectWindow => ({
  aspect: a, label: a, planned_min: planned, done_min: done, missed_min: planned - done,
  planned_cnt: n, done_cnt: Math.round(n * done / planned),
  n, unclassified_min: 0, ratios: [], ids: Array.from({ length: n }, (_, k) => a + '_p' + k), ...o,
});

const input = (o: Partial<DetectInput> = {}): DetectInput => ({
  scope: 'week', window_start: W0, window_end: W1,
  stat: stat(), tasks: [], aspects: [], log_cnt_by_day: [8, 7, 6, 6, 5, 4, 4], ...o,
});

const rule = (out: ReturnType<typeof detectAll>, id: string) => out.insights.filter(i => i.rule_id === id);
const why = (out: ReturnType<typeof detectAll>, id: string) => out.silent.find(s => s.rule_id === id)?.why;

describe('闸门 6：外行一眼看懂（analytics §1.1 + §7 代码化）', () => {
  it('超长、没数字、命中术语黑名单、动作不在白名单——四种都拒收', () => {
    const longLine = '这周的整体表现呈现出较为显著的下滑趋势值得注意，共 12 件没做成';
    expect(longLine.length).toBeGreaterThan(G.headMax);
    expect(gateSix(longLine, 'settle.day')).toBe('too_long');
    expect(gateSix('这周的事情都没做完', 'settle.day')).toBe('no_number');
    expect(gateSix('adherence 只有 40%', 'settle.day')).toBe('jargon:adherence');
    expect(gateSix('这周做成 3 件事', 'task.不存在')).toBe('no_action:task.不存在');
    expect(gateSix('这周做成 3 件事', 'settle.day')).toBeNull();
  });

  it('黑名单里的词一个都不许进 headline', () => {
    expect(JARGON).toEqual(['adherence', '中位比值', '分桶', '置信区间', '鲁棒', '归一化', '指纹']);
  });
});

describe('S0：L0 直读，不是 detector', () => {
  it('「没确认」和「不计入」都在同一行里说，不藏二级页', () => {
    const s = s0Summary(input({ stat: stat({ unknown_min: 240, unknown_cnt: 4, excluded_cnt: 2, excluded_min: 60 }) }));
    expect(s.big).toBe('67%');
    expect(s.line).toContain('本周排 12 件，做成 8 件');
    expect(s.line).toContain('时间上排了 10h');
    expect(s.line).toContain('另有 4 件没确认做没做');
    expect(s.line).toContain('2 件你判定不计入，已从分母扣除');
    expect(s.cold).toBe(false);
  });

  it('数据不足即沉默：说清还差几天，不给结论', () => {
    const s = s0Summary(input({ stat: stat({ days_with_log: 1 }) }));
    expect(s.cold).toBe(true);
    expect(s.big).toBeNull();
    expect(s.line).toMatch(/再记 2 天/);
  });

  it('压根没排过事：说「没有排过的事」，不算 0% 完成率', () => {
    const s = s0Summary(input({ stat: stat({ planned_min: 0, planned_cnt: 0, item_planned_cnt: 0, item_done_cnt: 0, item_rate: null, adherence: null }) }));
    expect(s.line).toContain('没有排过的事');
    expect(s.big).toBeNull();
  });

  it('排了事但都没定时长：照样按件报数，不说成「没排过事」（用户 11-26）', () => {
    const s = s0Summary(input({
      stat: stat({ planned_min: 0, done_min: 0, planned_cnt: 0, adherence: null, item_rate: 4 / 6,
        timeless_cnt: 5, timeless_min: 150, item_planned_cnt: 6, item_done_cnt: 4, item_own_cnt: 6, item_settled_cnt: 6 }),
    }));
    expect(s.big).toBe('67%');
    expect(s.line).toContain('排 6 件，做成 4 件');
    expect(s.line).toContain('其中 5 件没定时长');
    expect(s.line).not.toContain('没有排过的事');
  });

  it('有分钟账的时候，补一句没定时长的件数', () => {
    const s = s0Summary(input({ stat: stat({ timeless_cnt: 3, timeless_min: 90, item_planned_cnt: 12, item_done_cnt: 9, item_rate: 0.75 }) }));
    expect(s.line).toContain('做成 9 件');
    expect(s.line).toContain('其中 3 件没定时长');
  });
});

describe('S2 老完不成：宁可空着，不能冤枉事', () => {
  const stalled = () => task('t1', {
    title: '竞赛报名材料', planned_cnt: 4, done_cnt: 0, missed_cnt: 3, unknown_cnt: 0,
    planned_min: 160, missed_ids: ['t1_p1', 't1_p2', 't1_p3'], planned_ids: ['t1_p1', 't1_p2', 't1_p3', 't1_p4'],
  });

  it('四项判据全中才上榜，文案带次数与证据 id', () => {
    const out = detectAll(input({ tasks: [stalled()] }));
    const hit = rule(out, 'S2');
    expect(hit).toHaveLength(1);
    expect(hit[0].headline).toBe('「竞赛报名材料」排了 4 次，3 次没做成');
    expect(hit[0].headline.length).toBeLessThanOrEqual(G.headMax);
    expect(hit[0].action_id).toBe('task.split');
    expect(hit[0].evidence_ids).toEqual(['t1_p1', 't1_p2', 't1_p3']);
    expect(hit[0].reason).toContain('反向证据');
  });

  it('只做错了 1 次／还有 2 次没记录／已经放弃了——三种都不上榜', () => {
    expect(rule(detectAll(input({ tasks: [task('t1', { planned_cnt: 4, missed_cnt: 1, done_cnt: 0 })] })), 'S2')).toHaveLength(0);
    expect(rule(detectAll(input({ tasks: [task('t1', { planned_cnt: 5, missed_cnt: 2, unknown_cnt: 2 })] })), 'S2')).toHaveLength(0);
    expect(rule(detectAll(input({ tasks: [task('t1', { planned_cnt: 4, missed_cnt: 3, state: 'dropped' })] })), 'S2')).toHaveLength(0);
    expect(why(detectAll(input({ tasks: [task('t1', { planned_cnt: 2, missed_cnt: 2 })] })), 'S2')).toBe('no_candidate');
  });

  it('排了 3 次只做通过 1 次也不上榜：done_cnt 必须为 0（v0.2 的误报教训）', () => {
    expect(rule(detectAll(input({ tasks: [task('t1', { planned_cnt: 4, done_cnt: 1, missed_cnt: 3 })] })), 'S2')).toHaveLength(0);
  });

  it('按 missed_cnt 降序取前 3，长标题截到预算内仍然过闸门 6', () => {
    const tasks = [1, 2, 3, 4].map(k => task('t' + k, {
      title: '把专业课的东西整理一下并且把课后题做完' + k, planned_cnt: 3 + k, done_cnt: 0, missed_cnt: k + 1,
      missed_ids: ['m' + k],
    }));
    const hit = rule(detectAll(input({ tasks })), 'S2');
    expect(hit.map(h => h.metrics.missed_cnt)).toEqual([5, 4, 3]);
    for (const h of hit) {
      expect(h.gate_fail).toBeNull();
      expect(h.headline.length).toBeLessThanOrEqual(G.headMax);
    }
  });
});

describe('S3 能顺利完成（只报坏消息的提醒工具会被卸载）', () => {
  const steady = () => task('t1', {
    title: '操作系统实验报告', done_cnt: 3, planned_cnt: 3, missed_cnt: 0, shift_cnt: 0,
    planned_min: 360, done_min: 380, ratios: [1.0, 1.1, 0.9],
    first_date: '2026-11-17', last_done_date: '2026-11-21', done_ids: ['t1_p1', 't1_p2', 't1_p3'],
  });

  it('按时做完 2 次以上、没推过、没大幅超时 → 正面结论', () => {
    const hit = rule(detectAll(input({ tasks: [steady()] })), 'S3');
    expect(hit).toHaveLength(1);
    expect(hit[0].headline).toBe('「操作系统实验报告」3 次都按时做完了');
    expect(hit[0].severity).toBe('good');
    expect(hit[0].action_id).toBe('task.to_routine');
    expect(hit[0].evidence_ids).toHaveLength(3);
  });

  it('推过一次、超时两成以上、只做成 1 次、跨窗口太久——都不给正面结论', () => {
    expect(rule(detectAll(input({ tasks: [task('t', { done_cnt: 3, ratios: [1, 1, 1], first_date: W0, last_done_date: W1, shift_cnt: 1 })] })), 'S3')).toHaveLength(0);
    expect(rule(detectAll(input({ tasks: [task('t', { done_cnt: 3, ratios: [1.5, 1.4, 1.6], first_date: W0, last_done_date: W1 })] })), 'S3')).toHaveLength(0);
    expect(rule(detectAll(input({ tasks: [task('t', { done_cnt: 1, ratios: [1], first_date: W0, last_done_date: W1 })] })), 'S3')).toHaveLength(0);
    // 首次计划到最近一次完成跨了 3 个窗口：不算「稳定」
    expect(rule(detectAll(input({ tasks: [task('t', { done_cnt: 3, ratios: [1, 1, 1], first_date: '2026-10-01', last_done_date: W1 })] })), 'S3')).toHaveLength(0);
  });

  it('闸门 0 关着时 S3 照样说话：它只用「有实录」那一侧的证据', () => {
    const out = detectAll(input({ stat: stat({ record_trust: 0.3, unknown_cnt: 4, unknown_ids: ['u1', 'u2', 'u3', 'u4'] }), tasks: [steady()] }));
    expect(rule(out, 'S3')).toHaveLength(1);
    expect(rule(out, 'S2')).toHaveLength(0);
    expect(out.gate0).not.toBeNull();
  });
});

describe('S1 短板方面', () => {
  const pool = () => [
    aspect('study', 600, 200, 6, { label: '学习' }),
    aspect('life', 300, 120, 5, { label: '生活' }),
    aspect('admin', 400, 300, 5, { label: '杂务' }),
    aspect('social', 200, 150, 5, { label: '社交' }),
    aspect('health', 100, 70, 5, { label: '健康' }),
    aspect('__none__', 120, 0, 4, { label: '没认出来的事' }),
  ];

  it('最差 1 个 + 次差 1 个，未归类不进判断但要说出条数', () => {
    const hit = rule(detectAll(input({ aspects: pool() })), 'S1');
    expect(hit.map(h => h.metrics.aspect)).toEqual(['study', 'life']);
    expect(hit[0].headline).toBe('学习做成了 2/6 件，比整体低 33 个百分点');
    expect(hit[0].metrics.gap_pp).toBe(33);
    expect(hit[0].metrics.done_cnt).toBe(2);
    expect(hit[0].metrics.unclassified_cnt).toBe(4);
    expect(hit[0].reason).toContain('4 条我没认出来是哪方面的');
    expect(hit[0].action_id).toBe('task.list_aspect');
  });

  it('切片样本不足 5 条就明写没说；差距不到 12 个百分点也不说', () => {
    expect(why(detectAll(input({ aspects: [aspect('study', 600, 100, 4, { label: '学习' })] })), 'S1')).toBe('no_candidate');
    expect(rule(detectAll(input({ aspects: [aspect('study', 600, 420, 6, { label: '学习' })] })), 'S1')).toHaveLength(0);
    expect(rule(detectAll(input({ aspects: [aspect('study', 600, 300, 6, { label: '学习' })] })), 'S1')).toHaveLength(1);
  });

  it('未归类那一格自己不当短板：它没认出来，不是用户没做成', () => {
    const hit = rule(detectAll(input({ aspects: [aspect('__none__', 900, 0, 9, { label: '没认出来的事' }), aspect('study', 600, 200, 6, { label: '学习' })] })), 'S1');
    expect(hit.map(h => h.metrics.aspect)).toEqual(['study']);
    expect(hit[0].metrics.unclassified_cnt).toBe(9);
  });
});

describe('S4 估时偏差', () => {
  const biased = (ratios: number[]) => task('t1', { title: '复习概率论期中', ratios, planned_ids: ratios.map((_, k) => 't1_p' + k), planned_min: 200, done_min: 300 });

  it('中位比值 ≥1.3 → 低估，锚在 40 分钟上说人话', () => {
    const hit = rule(detectAll(input({ tasks: [biased([1.5, 1.6, 1.4, 1.5, 1.7])] })), 'S4');
    expect(hit).toHaveLength(1);
    expect(hit[0].headline).toBe('你说 40 分钟的事，平均做了 60 分钟');
    expect(hit[0].verdict).toBe('estimate_low');
    expect(hit[0].metrics.scaled_min).toBe(60);
    expect(hit[0].action_id).toBe('estimate.calib');
    expect(hit[0].reason).toContain('1.5');
  });

  it('比值 ≤0.75 → 高估；中间地带不开口', () => {
    expect(rule(detectAll(input({ tasks: [biased([0.7, 0.72, 0.68, 0.75, 0.7])] })), 'S4')[0].verdict).toBe('estimate_high');
    expect(rule(detectAll(input({ tasks: [biased([1.1, 1.05, 0.95, 1.2, 1.15])] })), 'S4')).toHaveLength(0);
  });

  it('样本不足 5 次不判；事务级不够时退回方面级', () => {
    expect(why(detectAll(input({ tasks: [biased([1.5, 1.5, 1.5, 1.5])] })), 'S4')).toBe('no_candidate');
    const byAspect = rule(detectAll(input({ aspects: [aspect('study', 200, 300, 5, { label: '学习', ratios: [1.5, 1.4, 1.6, 1.5, 1.5] })] })), 'S4');
    expect(byAspect).toHaveLength(1);
    expect(byAspect[0].metrics.basis).toBe('aspect');
  });
});

describe('S5 断记预警', () => {
  it('3 日均线连降 2 日 + 覆盖率 ≤50% 才说话，且不指责', () => {
    const out = detectAll(input({ stat: stat({ days_with_log: 3 }), log_cnt_by_day: [9, 8, 7, 6, 5, 4] }));
    const hit = rule(out, 'S5');
    expect(hit).toHaveLength(1);
    expect(hit[0].metrics.coverage).toBeCloseTo(0.43, 2);
    expect(hit[0].headline).toBe('连 2 天记得更少，只记 1 件事就行');
    expect(hit[0].reason).toContain('不是你的问题');
    expect(hit[0].action_id).toBe('timer.one');
  });

  it('覆盖率还够／均线没连着降两天／序列太短——都不算断记', () => {
    expect(rule(detectAll(input({ stat: stat({ days_with_log: 6 }), log_cnt_by_day: [9, 8, 7, 6, 5, 4] })), 'S5')).toHaveLength(0);
    expect(rule(detectAll(input({ stat: stat({ days_with_log: 3 }), log_cnt_by_day: [4, 5, 6, 7, 8, 9] })), 'S5')).toHaveLength(0);
    expect(rule(detectAll(input({ stat: stat({ days_with_log: 3 }), log_cnt_by_day: [9, 8, 7] })), 'S5')).toHaveLength(0);
  });
});

describe('闸门 0 与登记开关', () => {
  const unknown4 = { record_trust: 0.34, unknown_cnt: 4, unknown_ids: ['u1', 'u2', 'u3', 'u4'] };

  it('可信度不足时 S1/S2/S4 一起闭嘴，改说「先结个账」', () => {
    const out = detectAll(input({
      stat: stat(unknown4),
      tasks: [task('t1', { planned_cnt: 4, done_cnt: 0, missed_cnt: 3 })],
      aspects: [aspect('study', 600, 100, 6, { label: '学习' })],
    }));
    expect(why(out, 'S1')).toBe('gate0');
    expect(why(out, 'S2')).toBe('gate0');
    expect(out.gate0?.headline).toBe('本周有 4 件没确认，先结个账');
    expect(out.gate0?.action_id).toBe('settle.day');
    expect(out.gate0?.evidence_ids).toEqual(['u1', 'u2', 'u3', 'u4']);
    expect(out.gate0?.reason).toContain('60%');
  });

  it('登记表关掉某条探测器就完全不跑；静默期内也不跑', () => {
    const out = detectAll(input({ tasks: [task('t1', { planned_cnt: 4, done_cnt: 0, missed_cnt: 3 })], enabled: { S2: 0, S1: 1 } }));
    expect(why(out, 'S2')).toBe('off');
    const silenced = detectAll(input({ tasks: [task('t1', { done_cnt: 3, ratios: [1, 1, 1], first_date: W0, last_done_date: W1 })], silenced_until: { S3: W0 } }));
    expect(why(silenced, 'S3')).toBe('silenced');
  });

  it('窗口里只有 1 天有记录 → 五类结论全部沉默，原因写「天数不够」', () => {
    const out = detectAll(input({ stat: stat({ days_with_log: 1 }), tasks: [task('t1', { planned_cnt: 4, done_cnt: 0, missed_cnt: 3 })] }));
    expect(out.insights).toHaveLength(0);
    expect(out.silent.map(s => s.why).filter(w => w === 'few_days')).toHaveLength(5);
  });

  it('闸门 6 是硬闸：造出来的超长 headline 会被拒收并报 why', () => {
    const long = detectAll(input({ tasks: [task('t1', { title: '把专业课的东西整理一下并且把课后题做完然后再整理一遍错题本', planned_cnt: 4, done_cnt: 0, missed_cnt: 3 })] }));
    expect(rule(long, 'S2')).toHaveLength(1);   // 截断后仍在预算内
    expect(long.insights[0].headline.length).toBeLessThanOrEqual(G.headMax);
  });
});

describe('固定样本一次跑完全部探测器（analytics §7 的 CI 判据）', () => {
  const rich = () => detectAll({
    scope: 'week', window_start: W0, window_end: W1,
    stat: stat({ days_with_log: 3, adherence: 0.62 }),
    tasks: [
      task('t1', { title: '竞赛报名材料', planned_cnt: 4, done_cnt: 0, missed_cnt: 3, missed_ids: ['a'], planned_ids: ['a', 'b', 'c', 'd'] }),
      task('t2', { title: '操作系统实验报告', done_cnt: 3, planned_cnt: 3, ratios: [1, 1.1, 0.9], first_date: '2026-11-17', last_done_date: '2026-11-21', done_ids: ['e', 'f', 'g'], planned_ids: ['e', 'f', 'g'] }),
    ],
    aspects: [aspect('study', 600, 200, 6, { label: '学习', ratios: [1.6, 1.5, 1.7, 1.55, 1.6] }), aspect('life', 300, 150, 5, { label: '生活' })],
    log_cnt_by_day: [9, 8, 7, 6, 5, 4],
  });

  it('每条结论：headline ≤25 字、含数字、动作在白名单、证据不为空', () => {
    const ids = rich().insights.map(i => i.rule_id);
    expect(new Set(ids)).toEqual(new Set(['S1', 'S2', 'S3', 'S4', 'S5']));
    for (const c of rich().insights) {
      expect(c.gate_fail).toBeNull();
      expect(c.headline.length).toBeLessThanOrEqual(G.headMax);
      expect(c.headline).toMatch(/\d/);
      expect(ACTIONS[c.action_id]).toBeTruthy();
      expect(c.evidence_ids.length).toBeGreaterThan(0);
      for (const w of JARGON) expect(c.headline).not.toContain(w);
    }
  });
});
