import { weekdayOf } from '../core/date';
import { TRUST_GATE } from '../core/reconcile';
import { isPlanDone } from '../core/plan';
import type { PlanSlotRow } from '../types';
import type { ActivityRow } from './reportActivity';
import type { ReportGoal } from './reportFocus';

type Goal = Pick<ReportGoal, 'title' | 'rows'>;
type Plans = ReadonlyMap<string, Pick<PlanSlotRow, 'shifted_from_id'>>;
const confirmed = (r: ActivityRow) => isPlanDone(r.bucket) && r.outcome !== 'done_inferred';
const days = (rows: ActivityRow[]) => new Set(rows.map(r => r.date)).size;
const weekday = (date: string) => '周' + '一二三四五六日'[weekdayOf(date) - 1];
function duration(minutes: number) {
  const hours = Math.floor(minutes / 60);
  return [hours && hours + ' 小时', minutes % 60 && minutes % 60 + ' 分钟'].filter(Boolean).join(' ');
}
const named = (title: string) => '「' + (title.length > 24 ? Array.from(title).slice(0, 23).join('') + '…' : title) + '」';

// 按已结账的前后排期串联。自动续排的“没做”和“没做完”不计作主动顺延。
function finishedAfterShift(rows: readonly ActivityRow[], plans: Plans) {
  const byId = new Map(rows.map(r => [r.plan_slot_id, r]));
  const finished = new Map<string, ActivityRow[]>();
  for (const row of rows) {
    if (!confirmed(row) || !row.plan_slot_id || !row.task_id) continue;
    const chain = [row];
    let current = row;
    while (current.plan_slot_id) {
      const from = plans.get(current.plan_slot_id)?.shifted_from_id;
      const prev = from && byId.get(from);
      if (!prev || prev.task_id !== row.task_id || prev.bucket !== 'shifted' || prev.date >= current.date ||
          prev.shifted_to !== current.date) break;
      chain.push(prev);
      current = prev;
    }
    if (chain.length > 1) finished.set(current.plan_slot_id!, chain);
  }
  return [...finished.values()];
}

export function discover(rows: readonly ActivityRow[], goals: readonly Goal[], plans: Plans,
  coverage: { settled: number; minimum: number; changed: boolean; trust: number | null }) {
  if (coverage.changed || coverage.settled < coverage.minimum ||
      (coverage.trust != null && coverage.trust < TRUST_GATE)) return null;
  const chains = finishedAfterShift(rows, plans);
  if (chains.length >= 2) return {
    text: '这段时间，有 ' + chains.length + ' 件改过日期的计划后来做成了。', rows: chains.flat(),
  };
  if (chains[0]?.length >= 3) return {
    text: named(chains[0][0].title) + '顺延了 ' + (chains[0].length - 1) + ' 次，这次做成了。', rows: chains[0],
  };
  for (const goal of goals) {
    const logged = goal.rows.filter(r => r.log_ids.length && r.actual_min > 0 &&
      (confirmed(r) || r.bucket === 'partial' || r.bucket === 'unplanned'));
    const count = days(logged);
    if (count < 3) continue;
    const total = logged.reduce((sum, r) => sum + r.actual_min, 0);
    return { text: named(goal.title) + '分 ' + count + ' 天，累计 ' + duration(total) + '。', rows: logged };
  }
  for (const goal of goals) {
    const done = goal.rows.filter(confirmed);
    const count = days(done);
    if (count >= 3) return { text: '有 ' + count + ' 天，你都做成了和' + named(goal.title) + '有关的事。', rows: done };
  }
  return null;
}

type Achievement = { id: string; title: string; date: string; label: string };

// 每段保留一个完整事实，模型只能编排经过核对的片段。排期和目标成果不重复叙述。
export function weekScenes(goals: readonly Goal[], achievements: readonly Achievement[], settled: readonly string[]) {
  const dates = new Set(settled);
  const receipts = achievements.filter(a => dates.has(a.date));
  const finished = new Set(receipts.map(a => a.id));
  const scenes: string[] = receipts.slice(0, 2).map(a => '在' + weekday(a.date) + a.label + '了' + named(a.title));
  for (const goal of goals) {
    const rows = goal.rows.filter(r => dates.has(r.date) && !finished.has(r.task_id ?? '') && (confirmed(r) || r.bucket === 'partial'));
    if (!rows.length) continue;
    const subject = named(goal.title);
    const done = rows.filter(confirmed);
    const count = days(rows);
    const partial = rows.length - done.length;
    const time = rows.reduce((t, r) => t + (r.log_ids.length ? r.actual_min : 0), 0);
    const when = count > 1 ? '分 ' + count + ' 天' : '在' + weekday(rows[0].date);
    const action = done.length === 1 && !partial && done[0].title === goal.title
      ? '完成了' + subject
      : '推进了' + subject + (done.length ? '，做成 ' + done.length + ' 件事' : '') +
        (partial ? '，' + (done.length ? '另' : '') + '有 ' + partial + ' 次做了一部分' : '');
    scenes.push(when + action + (time ? '，共记下 ' + duration(time) : ''));
    if (scenes.length >= 6) break;
  }
  return [...new Set(scenes)];
}
