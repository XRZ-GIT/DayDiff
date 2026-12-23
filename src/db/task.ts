/**
 * M7 具象度门槛的落库侧（PRD §4.7）：评分 → 状态锁 → 拆小落库。
 * 判据本身在 src/core/concrete.ts（纯函数）；这里只做「查 kb 词表 + 写库 + 拦住不能进计划的事务」。
 * 对话式拆解是 P1，已砍；P0 给的是检查清单 + 规则拆段。
 */
import type { PlanPriority, PlanSlotRow, TaskRow } from '../types';
import { CONCRETE, type ConcreteResult, scoreConcrete, splitPlan } from '../core/concrete';
import { addDays, isValidDate, parseHM, toHM } from '../core/date';
import { textFp } from '../core/normalize';
import { kbVerbs } from '../kb/loader';
import { loadIndex, lookupText, vagueOf } from '../kb/query';
import { asSlot, get, markReportsChanged, put, transact } from './db';

/** 时段跨不跨午夜都算得出分钟（22:00–01:00＝180 分钟，不是负数） */
function hmSpan(start: string, end: string): number {
  const d = parseHM(end) - parseHM(start);
  return d > 0 ? d : d + 1440;
}

export interface ScoredTask { row: TaskRow; result: ConcreteResult }

/** 具象度只驱动 vague↔ready 这一对；其余状态是用户或事实决定的 */
function nextState(state: TaskRow['state'], plannable: boolean): TaskRow['state'] {
  if (state === 'done' || state === 'dropped' || state === 'someday') return state;
  return plannable ? (state === 'vague' ? 'ready' : state) : 'vague';
}

/** 查表补全 L-1 字段：aspect / verb_class / entity / is_vague，全部走本地词典，0 token */
async function classify(title: string) {
  const idx = await loadIndex();
  const hit = await lookupText(title, idx);
  const vague = await vagueOf(title, idx);
  return {
    lexicon: hit ? { verb_class: hit.verb_class, entity: hit.entity } : null,
    vague: vague ? { missing: (vague.missing ?? '').split(',').filter(Boolean), concreteness_max: vague.concreteness_max } : null,
    aspect: hit?.aspect ?? null,
    entity: hit?.entity ?? null,
    verb_class: hit?.verb_class ?? null,
  };
}

export async function scoreTask(task: TaskRow, opts: { persist?: boolean } = {}): Promise<ScoredTask> {
  const c = await classify(task.title);
  const result = scoreConcrete({
    title: task.title, deliverable: task.deliverable, first_step: task.first_step,
    estimate_min: task.estimate_min, verbs: kbVerbs(), vague: c.vague, lexicon: c.lexicon,
  });
  const row: TaskRow = {
    ...task,
    concreteness: result.score,
    // 分数不够就锁回 vague；够格才把 vague 提回 ready。
    // done/dropped 是历史事实、someday 是「想清楚了但没排期」，都不该被评分改写。
    state: nextState(task.state, result.plannable),
    aspect: task.aspect ?? c.aspect,
    entity: task.entity ?? c.entity,
    verb_class: task.verb_class ?? c.verb_class,
    updated_at: new Date().toISOString(),
  };
  if (opts.persist !== false) await put('task', row);
  return { row, result };
}

export interface NewTask {
  title: string; notes?: string | null; deliverable?: string | null; first_step?: string | null;
  estimate_min?: number | null; due_date?: string | null; routine_id?: string | null; parent_id?: string | null;
  origin?: TaskRow['origin']; id?: string;
  aspect?: string | null;
}

export function newTaskRow(init: NewTask): TaskRow {
  const now = new Date().toISOString();
  return {
    id: init.id ?? 't_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    title: init.title, notes: init.notes ?? null, state: 'vague', concreteness: 0,
    deliverable: init.deliverable ?? null, first_step: init.first_step ?? null,
    estimate_min: init.estimate_min ?? null, due_date: init.due_date ?? null,
    routine_id: init.routine_id ?? null, parent_id: init.parent_id ?? null,
    origin: init.origin ?? 'manual', shift_count: 0, aspect: init.aspect ?? null, verb_class: null,
    text_fp: textFp(init.title), entity: null, created_at: now, updated_at: now,
  };
}

/** 新建即评分：够格才 ready，否则留在 vague 那一堆里——vague 不拦排期（PRD §4.7 11-24 改口径），只影响推荐排序与催办措辞 */
export async function createTask(init: NewTask): Promise<ScoredTask> {
  return scoreTask(newTaskRow(init));
}

/**
 * 还没落库的草稿现算分：GapSheet 要在同一层里看到「还差哪几维」，
 * 不能靠提交失败之后的 toast 告诉用户（那是把门槛做成了死路）。
 */
export async function scoreDraft(init: NewTask): Promise<ConcreteResult> {
  const { result } = await scoreTask(newTaskRow(init), { persist: false });
  return result;
}

export interface PlanResult {
  ok: boolean; slot?: PlanSlotRow; score: number; missing: ConcreteResult['missing'];
  reason?: 'missing' | 'closed' | 'duplicate';
  /** 每个写都要能一键撤（design §1 P4）：撤销只删自己刚写的那格 */
  revert?: () => Promise<void>;
}

/**
 * 进今日计划的唯一入口：**一句话有什么就记什么，分数不再拦人**（用户 11-24：
 * 「我输入健身那就只记录健身进去」「不填时间无法记录也是不对的」）。
 * 具象度退回幕后：只用来排推荐标签与催办措辞，不再决定这条能不能进账。
 * 三种排期强度由传进来的时间自己决定（types PlannedMode）：
 * 给满两端＝timed，只给 start_time＝anchor（几点开始、不假装知道几点结束），什么都不给＝list。
 */
export async function planTask(taskId: string, date: string, init: Partial<PlanSlotRow> = {}, opts: { due_date?: string | null } = {}): Promise<PlanResult> {
  const task = await get('task', taskId);
  if (!task) return { ok: false, score: 0, missing: ['verb'], reason: 'missing' };
  return savePlan(task, false, date, init, opts);
}

/** 记下截止日，日常排期留给用户另外安排。 */
export async function saveDeadlineTask(selection: { id: string } | NewTask, due: string) {
  if (!isValidDate(due)) return null;
  const id = 'id' in selection && !('title' in selection) ? selection.id : undefined;
  if (id) {
    return updateDeadline(id, task => task.due_date === due && task.deadline_tracked
      ? null : { ...task, due_date: due, deadline_tracked: true });
  }
  if (!('title' in selection) || !selection.title.trim()) return null;
  const draft = newTaskRow({ ...selection, title: selection.title.trim(), due_date: due });
  const { row } = await scoreTask({ ...draft, deadline_tracked: true }, { persist: false });
  await transact(['task'], 'readwrite', async tx => { await tx.objectStore('task').add(row); });
  return { row, revert: () => transact(['task', 'plan_slot', 'log_entry'], 'readwrite', async tx => {
    const tasks = tx.objectStore('task');
    const current = await tasks.get(row.id);
    if (JSON.stringify(current) !== JSON.stringify(row)) return;
    if (await tx.objectStore('plan_slot').index('by_task').count(row.id) ||
      await tx.objectStore('log_entry').index('by_task').count(row.id)) return;
    await tasks.delete(row.id);
  }) };
}

export function finishDeadlineTask(id: string, date: string | null, book = date) {
  if (date !== null && (!isValidDate(date) || book !== null && !isValidDate(book))) return Promise.resolve(null);
  return updateDeadline(id, task => {
    if (!task.deadline_tracked || (task.deadline_completed_on ?? null) === date) return null;
    const { deadline_completed_on, deadline_completed_ledger, ...open } = task;
    return date ? { ...open, deadline_completed_on: date, ...(book && book !== date ? { deadline_completed_ledger: book } : {}) } : open;
  });
}

async function updateDeadline(id: string, change: (task: TaskRow) => TaskRow | null) {
  const stores = ['task', 'plan_slot', 'diff_report', 'setting'] as const;
  const result = await transact([...stores], 'readwrite', async tx => {
    const tasks = tx.objectStore('task');
    const before = await tasks.get(id);
    const updated = before && change(before);
    if (updated?.deadline_completed_on) {
      const running = (await tx.objectStore('setting').get('timer_active'))?.value;
      if (running && JSON.parse(running).task_id === id) return null;
    }
    if (!before || !updated) return null;
    const row = { ...updated, ...(updated.deadline_completed_on ? {hold:undefined} : {}), updated_at: new Date().toISOString() };
    await tasks.put(row);
    const dates:string[] = [];
    const effective = row.deadline_completed_ledger ?? row.deadline_completed_on ?? before.deadline_completed_ledger ?? before.deadline_completed_on;
    if (effective && before.deadline_completed_on !== row.deadline_completed_on) {
      for (const s of await tx.objectStore('plan_slot').index('by_task').getAll(id)) {
        if (s.date >= effective && !(await tx.objectStore('diff_report').get(s.date))?.confirmed_at) dates.push(s.date);
      }
    }
    await markReportsChanged(tx, ...dates);
    return { before, row, dates };
  });
  if (!result) return null;
  const { before, row, dates } = result;
  return { row, revert: () => transact([...stores], 'readwrite', async tx => {
    const tasks = tx.objectStore('task');
    const current = await tasks.get(id);
    if (JSON.stringify(current) !== JSON.stringify(row)) return;
    for (const date of dates) if ((await tx.objectStore('diff_report').get(date))?.confirmed_at) return;
    await tasks.put(before);
    if (dates.length) await markReportsChanged(tx, ...dates);
  }) };
}

/** 直接从一句话排计划时，事务与计划一起写入。 */
export async function planNewTask(task: NewTask, date: string, init: Partial<PlanSlotRow> = {}, opts: { due_date?: string | null } = {}): Promise<PlanResult> {
  return savePlan(newTaskRow(task), true, date, init, opts);
}

export function draftPlanSlot(task: TaskRow, date: string, init: Partial<PlanSlotRow>, stamp: string) {
  const start = init.start_time ?? null, end = init.end_time ?? null;
  const span = start && end ? hmSpan(start, end) : null;
  return asSlot({
    id: init.id ?? 'p_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    priority: init.priority,
    remind_at: init.remind_at,
    date, task_id: task.id, routine_id: init.routine_id ?? null,
    start_time: start, end_time: end,
    planned_mode: init.planned_mode ?? (start ? (end ? 'timed' : 'anchor') : 'list'),
    due_hint: init.due_hint ?? null,
    // 时段算得出来就按时段，算不出来只在「事务本来就写了预估」时留个数；
    // 给 anchor 编一个时长，就是把「不知道要开多久」写成假账。
    minutes: init.minutes ?? (span ?? (start ? null : task.estimate_min ?? null)),
    source: init.source ?? 'manual', confirmed: init.confirmed ?? 0,
    created_at: stamp, updated_at: stamp,
  });
}

async function savePlan(task: TaskRow, isNew: boolean, date: string, init: Partial<PlanSlotRow>, opts: { due_date?: string | null }): Promise<PlanResult> {
  const scored = await scoreTask(task, { persist: false });
  const stamp = new Date().toISOString();
  const slot = draftPlanSlot(task, date, init, stamp);
  const write = await transact(['task', 'plan_slot', 'diff_report'], 'readwrite', async tx => {
    const tasks = tx.objectStore('task');
    const slots = tx.objectStore('plan_slot');
    if ((await tx.objectStore('diff_report').get(date))?.confirmed_at) return { reason: 'closed' } as const;
    const before = await tasks.get(task.id);
    if (!isNew && !before) return { reason: 'missing' } as const;
    if ((isNew && before) || (await slots.index('uq').getKey(slot.uq_key)) != null || await slots.getKey(slot.id)) {
      return { reason: 'duplicate' } as const;
    }
    const current = before ?? task;
    if (current.deadline_completed_on || current.finished_book || current.hold && current.hold.kind !== 'later') return { reason: 'closed' } as const;
    const dueDate = opts.due_date ?? current.due_date;
    await tasks.put({
      ...current, hold: undefined, due_date: dueDate, concreteness: scored.result.score,
      aspect: current.aspect ?? scored.row.aspect, entity: current.entity ?? scored.row.entity,
      verb_class: current.verb_class ?? scored.row.verb_class,
      state: current.state === 'vague' || current.state === 'someday' ? 'ready' : current.state,
      updated_at: stamp,
    });
    await slots.add(slot);
    await markReportsChanged(tx, date);
    return { before, dueDate };
  });
  if (write.reason) return { ok: false, reason: write.reason, score: scored.result.score, missing: [] };
  return {
    ok: true, slot, score: scored.result.score, missing: [],
    revert: () => transact(['task', 'plan_slot', 'outcome', 'log_entry', 'diff_report','setting'], 'readwrite', async tx => {
      const running = (await tx.objectStore('setting').get('timer_active'))?.value;
      if (running && JSON.parse(running).slot_id === slot.id) return;
      const slots = tx.objectStore('plan_slot');
      if (JSON.stringify(await slots.get(slot.id)) !== JSON.stringify(slot) ||
        (await tx.objectStore('diff_report').get(date))?.confirmed_at || await tx.objectStore('outcome').get(slot.id) ||
        (await tx.objectStore('log_entry').index('by_task').getAll(task.id)).some(log=>log.date===date && log.created_at>=stamp)) return;
      await slots.delete(slot.id);
      const tasks = tx.objectStore('task');
      const current = await tasks.get(task.id);
      if (current && !write.before && current.updated_at === stamp
        && !await slots.index('by_task').count(task.id)
        && !await tx.objectStore('log_entry').index('by_task').count(task.id)
        && !await tasks.index('by_parent').count(task.id)) {
        await tasks.delete(task.id);
      } else if (current && write.before?.hold && !current.hold && current.updated_at === stamp) {
        await tasks.put({ ...current, hold: write.before.hold, state: write.before.state, due_date: write.before.due_date });
      } else if (current && write.before && current.due_date === write.dueDate && current.due_date !== write.before.due_date) {
        await tasks.put({ ...current, due_date: write.before.due_date });
      }
      await markReportsChanged(tx, date);
    }),
  };
}

export function setPlanPriority(id: string, priority: PlanPriority): Promise<(() => Promise<void>) | null> {
  return changePlanPreference(id, 'priority', priority);
}

export function setPlanReminder(id: string, time: string | undefined): Promise<(() => Promise<void>) | null> {
  if (time) parseHM(time);
  const revision = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  return changePlanPreference(id, 'remind_at', time, revision);
}

async function changePlanPreference<K extends 'priority' | 'remind_at'>(
  id: string, field: K, value: PlanSlotRow[K], reminderRevision?: string,
): Promise<(() => Promise<void>) | null> {
  const previous = await transact(['plan_slot', 'diff_report'], 'readwrite', async tx => {
    const slots = tx.objectStore('plan_slot');
    const slot = await slots.get(id);
    if (!slot || (slot[field] ?? (field === 'priority' ? 'normal' : undefined)) === value ||
      (await tx.objectStore('diff_report').get(slot.date))?.confirmed_at) return null;
    await slots.put({ ...slot, [field]: value, ...(reminderRevision ? { reminder_revision: reminderRevision } : {}) });
    return { value: slot[field], reminderRevision: slot.reminder_revision };
  });
  if (!previous) return null;
  return () => transact(['plan_slot', 'diff_report'], 'readwrite', async tx => {
    const slots = tx.objectStore('plan_slot');
    const slot = await slots.get(id);
    if (slot && slot[field] === value && (!reminderRevision || slot.reminder_revision === reminderRevision) &&
      !(await tx.objectStore('diff_report').get(slot.date))?.confirmed_at) {
      await slots.put({ ...slot, [field]: previous.value, ...(reminderRevision ? { reminder_revision: previous.reminderRevision } : {}) });
    }
  });
}

/**
 * 改一件事的名字：描述记错了要能改回来（用户 11-26「未入账时事件的描述应该可以修改」）。
 * 走 scoreTask 重算一遍——指纹、类目缺项、vague↔ready 都是从名字来的，只改 title 会留下一份对不上的指纹。
 * aspect 已被用户或词典定过的不重猜（`scoreTask` 里是 `task.aspect ?? c.aspect`），改名不该把归类冲掉。
 */
export async function renameTask(taskId: string, title: string): Promise<{ row: TaskRow; revert: () => Promise<void> } | null> {
  const cur = await get('task', taskId);
  const next = title.trim();
  if (!cur || !next || next === cur.title) return null;
  const { row } = await scoreTask({ ...cur, title: next, text_fp: textFp(next) }, { persist: false });
  const saved = await transact(['task'], 'readwrite', async tx => {
    const tasks = tx.objectStore('task');
    const latest = await tasks.get(taskId);
    if (!latest || JSON.stringify(latest) !== JSON.stringify(cur)) return false;
    await tasks.put(row);
    return true;
  });
  if (!saved) return null;
  return { row, revert: () => transact(['task'], 'readwrite', async tx => {
    const tasks = tx.objectStore('task');
    const latest = await tasks.get(taskId);
    if (!latest || latest.title !== row.title) return;
    // 改名只拥有名称、指纹和随名称改变的评分字段，不能回滚备注、进展或顺延。
    const restore = <K extends keyof TaskRow>(key: K) =>
      latest[key] === row[key] ? cur[key] : latest[key];
    await tasks.put({ ...latest, title: cur.title, text_fp: cur.text_fp,
      concreteness: restore('concreteness'), state: restore('state'), aspect: restore('aspect'),
      entity: restore('entity'), verb_class: restore('verb_class'), updated_at: new Date().toISOString() });
  }) };
}

/**
 * 一句话里说了「周五前／这两天」就把它记成截止日：待处理那列和过期判断都读这一列。
 * 只在原话给了限期或明确要清掉时写，别的字段一个都不碰（评分链由 scoreTask 重跑）。
 */
export async function setDueDate(taskId: string, date: string | null): Promise<{ before: string | null; revert: () => Promise<void> } | null> {
  const t = await get('task', taskId);
  if (!t || t.due_date === date) return null;
  const before = t.due_date;
  await put('task', { ...t, due_date: date, updated_at: new Date().toISOString() });
  return { before, revert: async () => { await put('task', { ...t, due_date: before }); } };
}

/**
 * 拆小并立刻把第一段排进给定时段：一次点击做完两件事，**撤销时两件一起收**。
 * 分两步写在页面里很容易漏：删了新建的段，却把指向它的那格计划留下（空绑定的格子会一直挂在时间轴上）。
 */
export async function splitAndPlan(
  taskId: string, date: string, start: number | null, minutes: number | null,
): Promise<SplitResult | null> {
  const init = start == null ? {} : { start_time: toHM(start), end_time: minutes ? toHM(start + minutes) : null, minutes };
  return saveSplit(taskId, { planOn: date }, { date, init });
}

export interface SplitResult {
  parent: TaskRow;
  kids: TaskRow[];
  slot: PlanSlotRow | null;
  revert: () => Promise<boolean>;
}

interface SplitOptions { parts?: number; each?: number; planOn?: string }

export function splitTask(taskId: string, opts: SplitOptions = {}): Promise<SplitResult | null> {
  return saveSplit(taskId, opts);
}

/**
 * 拆分即落库（PRD §4.7）：父事务退到 someday，子事务 ready 且 parent_id 指回来。
 * 段名用「（第 k/n 段）」而不是编造的子任务名——没有模型就不假装知道内容。
 */
async function saveSplit(taskId: string, opts: SplitOptions, firstPlan?: { date: string; init: Partial<PlanSlotRow> }): Promise<SplitResult | null> {
  const task = await get('task', taskId);
  if (!task || task.parent_id || task.hold || task.deadline_completed_on || task.state === 'done' || task.state === 'dropped') return null;
  const est = task.estimate_min ?? CONCRETE.maxEstimate;
  const want = opts.parts ?? splitPlan(est, opts.each ?? 30).n;
  const parts = Math.min(6, Math.max(2, want));
  const each = Math.min(CONCRETE.maxEstimate, splitPlan(est, Math.ceil(est / parts)).each);
  const now = new Date().toISOString();
  const splitId = Date.now().toString(36) + Math.random().toString(36).slice(2);
  const kids: TaskRow[] = [];
  for (let k = 0; k < parts; k++) {
    const tail = '（第 ' + (k + 1) + '/' + parts + '段）';
    const kid: TaskRow = {
      ...task, progress: undefined, target: undefined, alerts: undefined, cycle: undefined, hold: undefined,
      deadline_tracked: undefined, deadline_completed_on: undefined, deadline_completed_ledger: undefined, managed_step: true,
      id: 't_' + splitId + '-' + (k + 1), title: task.title + tail,
      // 分数不写死：让重新评分给出它，判据改了这里不会分叉
      state: 'ready', concreteness: 0, parent_id: task.id,
      deliverable: task.deliverable ?? (k === 0 ? (task.first_step ?? '做完第一段') : '完成第 ' + (k + 1) + ' 段'),
      first_step: task.first_step ?? ('接着第 ' + k + ' 段的结果往下做'),
      estimate_min: each,
      due_date: opts.planOn ? addDays(opts.planOn, k) : task.due_date,
      shift_count: 0, origin: 'ai_split', text_fp: textFp(task.title + tail),
      created_at: now, updated_at: now,
    };
    const scored = await scoreTask(kid, { persist: false });
    kids.push({ ...scored.row, state: 'ready', updated_at: now });
  }
  const parent: TaskRow = { ...task, state: 'someday', estimate_min: each, updated_at: now };
  const slot = firstPlan ? draftPlanSlot(kids[0], firstPlan.date, firstPlan.init, now) : null;
  const written = await transact(['task', 'plan_slot', 'diff_report'], 'readwrite', async tx => {
    const tasks = tx.objectStore('task');
    if (JSON.stringify(await tasks.get(taskId)) !== JSON.stringify(task) || await tasks.index('by_parent').count(taskId)) return false;
    if (slot && (await tx.objectStore('diff_report').get(slot.date))?.confirmed_at) return false;
    for (const kid of kids) {
      if (await tasks.getKey(kid.id)) return false;
    }
    for (const kid of kids) await tasks.add(kid);
    await tasks.put(parent);
    if (slot) {
      await tx.objectStore('plan_slot').add(slot);
      await markReportsChanged(tx, slot.date);
    }
    return true;
  });
  if (!written) return null;
  return {
    parent, kids, slot,
    revert: () => transact(['task', 'plan_slot', 'log_entry', 'outcome', 'diff_report'], 'readwrite', async tx => {
      const tasks = tx.objectStore('task');
      const slots = tx.objectStore('plan_slot');
      if (JSON.stringify(await tasks.get(taskId)) !== JSON.stringify(parent)) return false;
      if (slot && ((await tx.objectStore('diff_report').get(slot.date))?.confirmed_at ||
        JSON.stringify(await slots.get(slot.id)) !== JSON.stringify(slot))) return false;
      for (const kid of kids) {
        const expectedSlots = slot?.task_id === kid.id ? 1 : 0;
        if (JSON.stringify(await tasks.get(kid.id)) !== JSON.stringify(kid) ||
          await slots.index('by_task').count(kid.id) !== expectedSlots ||
          await tx.objectStore('log_entry').index('by_task').count(kid.id) ||
          await tx.objectStore('outcome').index('by_task').count(kid.id) ||
          await tasks.index('by_parent').count(kid.id)) return false;
      }
      if (slot) {
        if (await tx.objectStore('outcome').get(slot.id)) return false;
        await slots.delete(slot.id);
        await markReportsChanged(tx, slot.date);
      }
      for (const kid of kids) await tasks.delete(kid.id);
      await tasks.put(task);
      return true;
    }),
  };
}
