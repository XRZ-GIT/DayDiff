import { beforeAll, expect, it } from 'vitest';
import { normalize } from '../core/normalize';
import { shiftSlotToDate } from './day';
import { ruleOutcome, settleDay } from './diff';
import { validateSmartReport } from './llm';
import { windowItems } from './report';
import { loadReportActivity, saveActivityGroup } from './reportActivity';
import { applySmartGroups, loadReportFocus, makeGoals, smartReportInput } from './reportFocus';
import { createTask, planNewTask, planTask } from './task';
import { filterReportGoals, reviewDraftDate, reviewLink, riskLink } from '../ui/ReportOverview';
import { seedFresh } from './testutil';

beforeAll(seedFresh);

it('父目标先出现时，同一组内后到的人工归类仍保护整个目标，跨类搜索返回完整目标', async () => {
  const date = '2028-03-15';
  const parent = (await createTask({ title: '差旅结算' })).row;
  const first = (await planNewTask({ title: '补登车票', parent_id: parent.id }, date)).slot!;
  const second = (await planNewTask({ title: '提交发票' }, date)).slot!;
  for (const slot of [first, second]) await ruleOutcome({ plan_slot_id: slot.id, task_id: slot.task_id, date, state: 'done' });
  await settleDay(date, { confirm: true });
  const rows = await windowItems(date, date);
  const [a, b] = [first, second].map(slot => rows.find(row => row.plan_slot_id === slot.id)!);
  const category = (label: string, row: typeof a) => ({ label, rows: [row], plannedMin: 0, actualMin: 0, unplannedMin: 0 });
  const groups = [category('交通', a), category('发票', b)];
  const focus = await loadReportFocus(date, date, date, rows);
  const names = new Map([[normalize(b.title), '差旅结算']]);
  const goals = makeGoals(groups, names, new Set(), focus.taskMap, focus.plans);
  expect(goals).toHaveLength(1);
  expect(goals[0]).toMatchObject({ title: '差旅结算', locked: true, done: 2 });
  expect(smartReportInput(goals, [], []).goals).toEqual([]);
  expect(filterReportGoals(goals, groups, '差旅结算', 'done')[0]?.rows).toEqual([a, b]);
  expect(filterReportGoals(goals, groups, '交通', 'done')[0]?.rows).toEqual([a]);
  expect(filterReportGoals(goals, groups, '提交发票', 'missed')).toEqual([]);
});

it('本周建议从下周打开排期草稿，已有事项定位原安排', () => {
  const book = '2026-12-03';
  const date = reviewDraftDate('week', '2026-12-06', book);
  const choice = { text: '', actionText: '', rows: [], draft: { title: '复习单词', minutes: 30 } };
  expect(date).toBe('2026-12-07');
  expect(reviewDraftDate('week', '2026-11-29', book)).toBe('2026-12-04');
  expect(reviewLink(choice, date, book, false, [])).toEqual({
    label: '排到 12/07',
    href: '#/today?pick=1&d=2026-12-07&draft=' + encodeURIComponent(choice.draft.title) + '&minutes=30',
  });
  const existing = { date: '2026-11-28', slotId: 'previous', taskId: 'original' };
  expect(reviewLink({ ...choice, existing }, date, book, false, []).href).toBe('#/reconcile?d=2026-11-28&item=previous');
  expect(riskLink({ date: book, slotId: 'today' }, book, false)).toBe('#/today?d=2026-12-03&plan=today');
  expect(riskLink({ date: book, slotId: 'today' }, book, true)).toBe('#/reconcile?d=2026-12-03&item=today');
});

it('按明确目标合并不同名称，按原始记录计数，单独展示可撤销', async () => {
  const date = '2028-03-14';
  const titles = ['【上海差旅报销】补发票', '【上海差旅报销】上传凭证', '上传合同'];
  for (const title of titles) {
    const slot = (await planNewTask({ title }, date, { priority: 'must' })).slot!;
    await ruleOutcome({ plan_slot_id: slot.id, task_id: slot.task_id, date, state: 'done' });
  }
  await settleDay(date, { confirm: true });
  const rows = await windowItems(date, date);
  const focus = await loadReportFocus(date, date, date, rows);
  const load = async () => {
    const activity = await loadReportActivity(rows, date, date, [date]);
    return makeGoals(activity.groups, activity.groupNames, activity.separateTitles, focus.taskMap, focus.plans);
  };
  let goals = await load();
  expect(goals[0]).toMatchObject({ title: '上海差旅报销', done: 2, mustDone: 2 });
  expect(goals.flatMap(goal => goal.rows)).toHaveLength(rows.length);
  const revert = await saveActivityGroup([titles[1]], '', true);
  goals = await load();
  expect(goals.find(goal => goal.title === titles[1])?.locked).toBe(true);
  expect(goals.find(goal => goal.title === '上海差旅报销')?.done).toBe(1);
  const input = smartReportInput(goals, [], []);
  expect(input.goals.some(row => normalize(row.title) === normalize(titles[1]))).toBe(false);
  const reply = validateSmartReport({ groups: [
    { label: '本期材料处理', ids: [1, 2] }, { label: '重复引用', ids: [1, 2] }, { label: '虚构编号', ids: [2, 90] },
  ], highlight: 99 }, input);
  const smartGroups = applySmartGroups(goals, input, reply);
  expect(reply?.groups).toHaveLength(1);
  expect(reply?.highlight).toBeNull();
  expect(smartGroups.flatMap(goal => goal.rows)).toHaveLength(rows.length);
  expect(smartGroups.some(goal => goal.locked && goal.title === titles[1])).toBe(true);
  await revert();
  expect((await load()).find(goal => goal.title === '上海差旅报销')?.done).toBe(2);
});

it('临期必须做全部可见，完成或顺延后更新，待确认不冒充没做', async () => {
  const book = '2028-04-06';
  const next = '2028-04-07';
  const [todayPlan, tomorrowPlan] = await Promise.all([
    planNewTask({ title: '递交合同' }, book, { priority: 'must' }),
    planNewTask({ title: '提交回执' }, next, { priority: 'must' }),
  ]);
  const getRisks = () => loadReportFocus('2028-04-03', '2028-04-09', book, []).then(view => view.risks);
  expect((await getRisks()).map(risk => [risk.title, risk.due, risk.missed])).toEqual([
    ['递交合同', book, 0], ['提交回执', next, 0],
  ]);
  await ruleOutcome({ plan_slot_id: todayPlan.slot!.id, task_id: todayPlan.slot!.task_id, date: book, state: 'done' });
  expect((await getRisks()).map(risk => risk.title)).toEqual(['提交回执']);
  await shiftSlotToDate(tomorrowPlan.slot!.id, '2028-04-11');
  expect(await getRisks()).toEqual([]);
});

it('周日遗留的必须做在新周继续警示，更新后仍可查到原账', async () => {
  const old = '2028-05-07';
  const book = '2028-05-08';
  const slot = (await planNewTask({ title: '交收据' }, old, { priority: 'must' })).slot!;
  await ruleOutcome({ plan_slot_id: slot.id, task_id: slot.task_id, date: old, state: 'missed' });
  await settleDay(old, { confirm: true });
  const getRisk = async () => (await loadReportFocus(book, '2028-05-14', book, [])).risks
    .find(risk => risk.slotId === slot.id);
  expect(await getRisk()).toMatchObject({ due: old, bucket: 'missed', missed: 1, rows: [{ date: old, plan_slot_id: slot.id }] });
  await ruleOutcome({ plan_slot_id: slot.id, task_id: slot.task_id, date: old, state: 'done' });
  expect(await getRisk()).toBeUndefined();
});

it('同一事项的独立排期单独结清，顺延只承接对应的那一次', async () => {
  const book = '2028-06-01';
  const evening = (await planNewTask({ title: '清点物料' }, book, { priority: 'must', start_time: '19:00' })).slot!;
  const morning = (await planTask(evening.task_id!, book, { priority: 'must', start_time: '09:00' })).slot!;
  const getRisk = async () => (await loadReportFocus(book, book, book, [])).risks.find(risk => risk.id === evening.task_id);
  expect((await getRisk())?.slotId).toBe(morning.id);
  await ruleOutcome({ plan_slot_id: morning.id, task_id: morning.task_id, date: book, state: 'done' });
  expect((await getRisk())?.slotId).toBe(evening.id);
  const shifted = (await shiftSlotToDate(evening.id, '2028-06-02'))!.copy;
  expect(await getRisk()).toMatchObject({ slotId: shifted.id, due: shifted.date, shifted: 1 });
  await ruleOutcome({ plan_slot_id: shifted.id, task_id: shifted.task_id, date: shifted.date, state: 'done' });
  expect((await loadReportFocus(book, shifted.date, shifted.date, [])).risks.some(risk => risk.id === morning.task_id)).toBe(false);
});
