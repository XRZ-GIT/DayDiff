// M7 评分的落库自证（PRD §4.7）：种子必须与判据一致。11-24 起分数不再决定能不能排期，只决定措辞与排序。
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { CONCRETE, isPlannable } from '../core/concrete';
import { addDays } from '../core/date';
import { installKb, type KbJson } from '../kb/loader';
import { all, clearAll, get, byIndex } from './db';
import { DEMO_TODAY, seedDemo } from './demo';
import { createTask, finishDeadlineTask, planNewTask, planTask, renameTask, saveDeadlineTask, scoreDraft, scoreTask, splitAndPlan, splitTask } from './task';
import { openLoops, previewDay, settleDay } from './diff';

const kb = JSON.parse(readFileSync(new URL('../../docs/kb/dist/kb.json', import.meta.url), 'utf8')) as KbJson;

beforeAll(async () => {
  await clearAll();
  await seedDemo(true);
  await installKb(true, kb);
});

describe('种子与判据一致', () => {
  it('16 条事务的具象度和状态都能被判据复现：改了一侧就必须改另一侧', async () => {
    const rows = await all('task');
    expect(rows.length).toBe(16);
    const bad: string[] = [];
    for (const t of rows) {
      const r = await scoreTask(t, { persist: false });
      if (r.result.score !== t.concreteness) bad.push(`${t.title} 分数 ${t.concreteness}≠${r.result.score}`);
      const locked = !isPlannable(r.result.score) && !['done', 'dropped', 'someday'].includes(t.state);
      if (locked && t.state !== 'vague') bad.push(`${t.title} 该锁 vague 却是 ${t.state}`);
      if (!locked && t.state === 'vague' && r.result.score >= CONCRETE.gate) bad.push(`${t.title} 够格却锁着`);
    }
    expect(bad).toEqual([]);
  });

  it('今天排进计划的事务都够格（<75 的只能待在「还没说清」那一堆）', async () => {
    const slots = await byIndex('plan_slot', 'by_date', DEMO_TODAY);
    const tasks = new Map((await all('task')).map(t => [t.id, t]));
    const planned = slots.filter(s => s.task_id).map(s => tasks.get(s.task_id!)!);
    expect(planned.length).toBeGreaterThan(0);
    for (const t of planned) expect(isPlannable(t.concreteness), t.title).toBe(true);
  });
});

describe('新建即评分', () => {
  it('四项齐全 → ready / 100，顺带把 aspect 与 entity 从词典填上', async () => {
    const { row, result } = await createTask({
      id: 't_new1', title: '写完概率论 2 套真题', deliverable: '2 套真题写完并订正',
      estimate_min: 120, first_step: '翻到 2019 年那套',
    });
    expect(result.score).toBe(100);
    expect(row.state).toBe('ready');
    expect(row.text_fp).toBeTruthy();
    expect((await get('task', 't_new1'))?.concreteness).toBe(100);
  });

  it('「有点事」这种说法被 vague_terms 压到 25 分，锁在收集箱', async () => {
    const { row, result } = await createTask({ id: 't_new2', title: '有点事', estimate_min: 30 });
    expect(result.score).toBeLessThanOrEqual(25);
    expect(result.is_vague).toBe(true);
    expect(row.state).toBe('vague');
  });

  it('空隙弹层的现算分不落库，缺的维度在这一层就补得回来', async () => {
    const bare = await scoreDraft({ id: 't_draft', title: '复习概率论期中', estimate_min: 60 });
    expect(bare.missing).toEqual(expect.arrayContaining(['deliverable']));
    expect(isPlannable(bare.score)).toBe(false);
    expect(await get('task', 't_draft')).toBeUndefined();
    const full = await scoreDraft({
      id: 't_draft', title: '复习概率论期中', estimate_min: 60,
      deliverable: '做完 2019 真题并订错', first_step: '翻开 2019 那套第 1 页',
    });
    expect(isPlannable(full.score)).toBe(true);
    expect(await get('task', 't_draft')).toBeUndefined();
  });
});

describe('进今日计划的门', () => {
  it('已有事项重复排期返回明确原因，结账日拒绝新建且不留下事务', async () => {
    const date = '2026-12-11';
    const first = await planNewTask({ id: 'plan_dupe_fixture', title: '检查排期回归' }, date);
    expect(first.ok).toBe(true);
    const [a, b] = await Promise.all([planTask('plan_dupe_fixture', date), planTask('plan_dupe_fixture', date)]);
    expect([a.reason, b.reason]).toEqual(['duplicate', 'duplicate']);
    expect(await byIndex('plan_slot', 'by_task', 'plan_dupe_fixture')).toHaveLength(1);
    await settleDay(date, { confirm: true });
    expect((await planNewTask({ id: 'closed_plan_fixture', title: '不能留下空事务' }, date)).reason).toBe('closed');
    expect(await get('task', 'closed_plan_fixture')).toBeUndefined();
  });

  it('不够格照样入账：一句话有什么就记什么（11-24 用户拍板，门槛不再拦人）', async () => {
    const r = await planTask('t_new2', DEMO_TODAY);
    expect(r.ok).toBe(true);
    expect(r.score).toBeLessThan(CONCRETE.gate);                 // 分数照算，只是不再决定能不能进账
    expect(await get('plan_slot', r.slot!.id)).toBeDefined();
    await r.revert!();
    expect(await get('plan_slot', r.slot!.id)).toBeUndefined();  // 撤销仍然干净
  });

  it('够格 → 落库；没给时段就是清单轨，给了时段才升格 timed', async () => {
    const list = await planTask('t_new1', DEMO_TODAY);
    expect(list.ok).toBe(true);
    expect(list.slot!.planned_mode).toBe('list');
    expect(list.slot!.minutes).toBe(120);                      // 默认拿事务自己的预估
    const timed = await planTask('t_new1', DEMO_TODAY, { id: 'p_timed', start_time: '14:00', end_time: '16:00' });
    expect(timed.slot!.planned_mode).toBe('timed');
    expect((await get('plan_slot', timed.slot!.id))?.date).toBe(DEMO_TODAY);
  });

  it('一句话只给钟点＝anchor（不编结束也不编时长）；只给多久＝list 但把时长带走', async () => {
    const pin = await planTask('t_new1', DEMO_TODAY, { id: 'p_pin', start_time: '14:00' });
    expect([pin.slot!.planned_mode, pin.slot!.end_time, pin.slot!.minutes]).toEqual(['anchor', null, null]);
    // 上一用例已在今天留过一格（uq_key＝date|start|task），这里换个日子才不撞唯一键
    const dur = await planTask('t_new1', addDays(DEMO_TODAY, 1), { id: 'p_dur', minutes: 40 });
    expect([dur.slot!.planned_mode, dur.slot!.minutes]).toEqual(['list', 40]);
  });
});

describe('拆分即落库', () => {
  it('180 分钟的事务拆成 6 段，父退到 someday，段段可计划', async () => {
    const parent = (await all('task')).find(t => t.title === '复习概率论期中')!;
    expect(parent.state).toBe('ready');
    expect(parent.estimate_min).toBe(180);                     // 条件 3 缺：超了 120
    const r = (await splitTask(parent.id))!;
    expect(r.parent.state).toBe('someday');
    expect(r.kids).toHaveLength(6);
    for (const k of r.kids) {
      expect(k.parent_id).toBe(parent.id);
      expect(k.state).toBe('ready');
      expect(k.estimate_min).toBeLessThanOrEqual(CONCRETE.maxEstimate);
      expect(k.title).toMatch(/（第 \d\/6段）/);
    }
    expect(r.kids.every(k => k.concreteness >= CONCRETE.gate)).toBe(true);
    const again = await get('task', parent.id);
    expect(again?.state).toBe('someday');                      // 落库了，不只是返回值
  });

  it('指定 parts 与 planOn：段数可改，due 逐日错开', async () => {
    const t = (await all('task')).find(x => x.id === 't_new1')!;
    const r = (await splitTask(t.id, { parts: 3, planOn: DEMO_TODAY }))!;
    expect(r.kids).toHaveLength(3);
    expect(new Set(r.kids.map(k => k.due_date)).size).toBe(3);
    expect(r.kids[0].deliverable).toBeTruthy();               // 第一段拿起步动作当交付物，保证可开工
  });

  it('待排期的三段保留同一个原截止日，撤销恢复原事项全部字段', async () => {
    const date = '2028-06-01';
    const planned = await planNewTask({ title: '整理会议纪要', estimate_min: 90, due_date: date }, date);
    const before = (await get('task', planned.slot!.task_id!))!;
    const [first, raced] = await Promise.all([splitTask(before.id, { parts: 3 }), splitTask(before.id, { parts: 3 })]);
    const split = (first ?? raced)!;
    expect([first, raced].filter(Boolean)).toHaveLength(1);
    expect(split.kids.map(kid => kid.due_date)).toEqual([date, date, date]);
    expect(split.slot).toBeNull();
    expect((await byIndex('plan_slot', 'by_date', date)).map(slot => slot.id)).toEqual([planned.slot!.id]);
    expect(await split.revert()).toBe(true);
    expect(await split.revert()).toBe(false);
    expect(await get('task', before.id)).toEqual(before);
    expect(await byIndex('task', 'by_parent', before.id)).toEqual([]);
  });
});

describe('一句话里的截止说法落到截止日（用户 11-26「这两天要完成的事该怎么处理」）', () => {
  it('planTask 带 due_date：写进去，撤销一起还原', async () => {
    const t = await createTask({ title: '交报销单' });
    const r = await planTask(t.row.id, DEMO_TODAY, { start_time: '15:00' }, { due_date: addDays(DEMO_TODAY, 1) });
    expect(r.ok).toBe(true);
    expect((await get('task', t.row.id))?.due_date).toBe(addDays(DEMO_TODAY, 1));
    await r.revert!();
    expect((await get('task', t.row.id))?.due_date).toBeNull();
  });

  it('这句话没说限期就不动原来那列', async () => {
    const t = await createTask({ title: '还书', due_date: addDays(DEMO_TODAY, 5) });
    await planTask(t.row.id, DEMO_TODAY, {}, {});
    expect((await get('task', t.row.id))?.due_date).toBe(addDays(DEMO_TODAY, 5));
  });
});

describe('拆小并排第一段：撤销要把新格子一起收（11-26）', () => {
  it('拆完第一段落在给定时段，撤销后新格子与新事务都不在', async () => {
    const t = await createTask({ title: '读完《社会学》前三章', estimate_min: 180 });
    const r = await splitAndPlan(t.row.id, DEMO_TODAY, 600, 30);
    expect(r).not.toBeNull();
    const kids = r!.kids;
    const slots = await byIndex('plan_slot', 'by_date', DEMO_TODAY);
    const mine = slots.filter(s => s.task_id === kids[0].id);
    expect(mine).toHaveLength(1);
    expect([mine[0].start_time, mine[0].end_time]).toEqual(['10:00', '10:30']);
    await r!.revert();
    const after = await byIndex('plan_slot', 'by_date', DEMO_TODAY);
    expect(after.some(s => s.task_id === kids[0].id)).toBe(false);
    expect(await get('task', kids[1].id)).toBeUndefined();
    expect((await get('task', t.row.id))?.state).toBe(t.row.state);
  });

  it('目标日已经结账时整笔拒绝，第一段结账后也不会留下悬空计划', async () => {
    const date = '2028-06-04';
    const t = (await createTask({ title: '核对差旅报销单', estimate_min: 90 })).row;
    const split = (await splitAndPlan(t.id, date, null, null))!;
    expect(split.slot?.planned_mode).toBe('list');
    await settleDay(date, { confirm: true });
    expect(await split.revert()).toBe(false);
    expect(await get('task', split.kids[0].id)).toBeDefined();
    expect(await get('plan_slot', split.slot!.id)).toBeDefined();
    const other = (await createTask({ title: '复习单元测试题', estimate_min: 60 })).row;
    expect(await splitAndPlan(other.id, date, null, null)).toBeNull();
    expect(await get('task', other.id)).toEqual(other);
    expect(await byIndex('task', 'by_parent', other.id)).toEqual([]);
  });
});

describe('改描述：名字记错了要能改回来（用户 11-26「未入账时事件的描述应该可以修改」）', () => {
  it('改名重算指纹与类目，撤销还原整行', async () => {
    const t = await createTask({ title: '交概率论作业', origin: 'manual' });
    const before = t.row.text_fp;
    const r = await renameTask(t.row.id, '复习概率论期中');
    expect([r?.row.title, r?.row.text_fp !== before]).toEqual(['复习概率论期中', true]);
    await r!.revert();
    expect((await get('task', t.row.id))?.title).toBe('交概率论作业');
  });

  it('空名字不改，查不到的事务返回 null', async () => {
    const t = await createTask({ title: '还书', origin: 'manual' });
    expect(await renameTask(t.row.id, '   ')).toBeNull();
    expect(await renameTask('t_nope', '别的')).toBeNull();
    expect((await get('task', t.row.id))?.title).toBe('还书');
  });
});

describe('评分不改写历史', () => {
  it('done 与 someday 的分数照样打，但状态不回滚成 vague', async () => {
    const done = (await all('task')).find(t => t.state === 'done')!;
    const r = await scoreTask(done, { persist: false });
    expect(r.row.state).toBe('done');
    const someday = (await all('task')).find(t => t.title === '帮家里查医保报销材料')!;
    expect(someday.concreteness).toBeLessThan(CONCRETE.gate);
    expect((await scoreTask(someday, { persist: false })).row.state).toBe('someday');
  });
});

it('截止事项可跨日保留、改截止日及完成，按需排期才进入日账', async () => {
  const today = '2027-11-24';
  const due = '2027-12-03';
  const saved = await saveDeadlineTask({ title: '寄回借来的样书' }, due);
  const id = saved!.row.id;
  expect(saved!.row).toMatchObject({ due_date: due, deadline_tracked: true });
  expect(await byIndex('plan_slot', 'by_task', id)).toEqual([]);
  expect((await openLoops(addDays(due, 1), 200)).some(row => row.task_id === id)).toBe(false);
  expect((await previewDay(due)).items.some(row => row.task_id === id)).toBe(false);

  const earlier = addDays(due, -2);
  const edited = await saveDeadlineTask({ id }, earlier);
  expect((await get('task', id))?.due_date).toBe(earlier);
  await edited!.revert();
  expect((await get('task', id))?.due_date).toBe(due);

  const plan = await planTask(id, today);
  expect(plan.ok).toBe(true);
  expect((await get('task', id))?.due_date).toBe(due);
  const finished = await finishDeadlineTask(id, addDays(due, 1));
  expect((await get('task', id))?.deadline_completed_on).toBe(addDays(due, 1));
  expect((await previewDay(today)).items.find(row => row.task_id === id)?.bucket).toBe('unknown');
  expect((await previewDay(due)).items.some(row => row.task_id === id)).toBe(false);
  await finished!.revert();
  expect((await get('task', id))?.deadline_completed_on).toBeUndefined();
});

it('未排期的截止事项可以撤销新建，拒绝无效截止日期', async () => {
  const saved = await saveDeadlineTask({ title: '核对换领手续' }, '2027-11-30');
  expect(await saveDeadlineTask({ id: saved!.row.id }, '2027-11-31')).toBeNull();
  await saved!.revert();
  expect(await get('task', saved!.row.id)).toBeUndefined();
});
