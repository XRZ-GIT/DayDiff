/**
 * 动作白名单的唯一落地处（design 闸门 4：每条结论/提醒的动作都必须真能点）。
 * 页面只传 action id 和目标 id，跳转与写库都在这里收口，避免同一句「挪到明天」有两套实现。
 */
import { useCallback } from 'react';
import type { ActionRunner } from './ReminderCenter';
import { addDays, dayWord } from '../core/date';
import { median } from '../core/normalize';
import { dropTask, editSlot, shiftSlotToDate, startTimer, todayLedger } from '../db/day';
import { splitTask, type SplitResult } from '../db/task';
import { all, get, put } from '../db/db';
import { invalidate, runAction } from './live';
import { toast, undoable } from './toast';
import { reviewActionLink } from './route';
import type { TaskRow } from '../types';

export const goHash = (hash: string) => { window.location.hash = hash; };

export async function shiftPlan(slotId: string, date: string, title?: string): Promise<boolean> {
  try {
    const result = await runAction(() => shiftSlotToDate(slotId, date));
    if (!result) {
      toast('顺延未保存，请核对目标日是否已排过或已结账');
      return false;
    }
    const destination = dayWord(date, todayLedger());
    const shortDate = date.slice(5).replace('-', '/');
    const label = destination.endsWith(shortDate) ? destination : destination + '（' + shortDate + '）';
    await undoable('已顺延到' + label + (title ? ' · ' + title : ''), result.revert);
    return true;
  } catch {
    toast('顺延保存失败，请再试一次');
    return false;
  }
}

export function showSplitResult(message: string, result: SplitResult): Promise<void> {
  return undoable(message, async () => {
    try {
      if (!await result.revert()) toast('事项已有后续改动，无法撤销拆分');
    } catch {
      toast('没能撤销拆分');
    }
  });
}

const VIEW: Record<string, string> = {
  'view.today': '#/today', 'view.clarify': '#/today?pick=1', 'view.report': '#/report',
  // 「看这类事务」原来跳收集箱，那一页删了：这类事的占比与明细在报告页，就指那儿
  'task.list_aspect': '#/report',
};

async function setState(taskId: string, state: TaskRow['state'], label: string) {
  const t = await get('task', taskId);
  if (!t) { toast('这条事务已经不在了'); return; }
  const before = { ...t };
  await put('task', { ...t, state, updated_at: new Date().toISOString() });
  invalidate();
  await undoable(label, async () => { await put('task', before); });
}

/** 按实测时长排：拿这件事历史实录的中位数改写这一格的时长（PRD §4.5 estimate.calib） */
async function calibSlot(slotId: string) {
  const slot = await get('plan_slot', slotId);
  if (!slot) return;
  const logs = (await all('log_entry')).filter(l => l.task_id === slot.task_id && l.minutes > 0);
  if (!logs.length) { toast('这件事还没有实测记录，先记一笔再按实测排'); return; }
  const m = Math.max(15, Math.round((median(logs.map(l => l.minutes)) ?? 0) / 15) * 15);
  const start = slot.start_time;
  const revert = await runAction(() => editSlot(slotId, { minutes: m, end_time: start ? hm(parse(start) + m) : slot.end_time }));
  await undoable('已按实测 ' + m + ' 分钟改这一格', revert);
}

const parse = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
const hm = (m: number) => String(Math.floor(Math.min(1439, m) / 60)).padStart(2, '0') + ':' + String(Math.min(1439, m) % 60).padStart(2, '0');

export function useActions(date: string): ActionRunner {
  return useCallback(async (id: string, arg: { taskId?: string | null; slotId?: string | null } = {}) => {
    const review = reviewActionLink(id, date, arg.slotId);
    if (review) { goHash(review); return; }
    if (VIEW[id]) { goHash(VIEW[id]); return; }
    const taskId = arg.taskId ?? null;
    const slotId = arg.slotId ?? null;
    switch (id) {
      case 'task.split': {
        if (!taskId) { toast('要先选中一件事'); return; }
        try {
          const result = await splitTask(taskId, { parts: 3 });
          if (!result) { toast('这件事当前无法拆分'); return; }
          await showSplitResult('已拆成 ' + result.kids.length + ' 段，待排期', result);
          return true;
        } catch {
          toast('拆分未保存，请重试');
        }
        return;
      }
      case 'task.drop': {
        if (!taskId) { toast('要先选中一件事'); return; }
        const revert = await runAction(() => dropTask(taskId));
        await undoable('已标为放弃：格子留着，完成率不再算它', revert);
        return;
      }
      case 'task.someday': {
        if (!taskId) { toast('要先选中一件事'); return; }
        await setState(taskId, 'someday', '已收进「改天再说」');
        return;
      }
      case 'task.tomorrow': {
        if (slotId) {
          await shiftPlan(slotId, addDays(date, 1));
          return;
        }
        if (!taskId) { toast('要先选中一件事'); return; }
        const t = await get('task', taskId);
        if (!t) return;
        const before = { ...t };
        await put('task', { ...t, due_date: addDays(date, 1), updated_at: new Date().toISOString() });
        invalidate();
        await undoable('到期日改到明天', async () => { await put('task', before); });
        return;
      }
      case 'task.to_routine': {
        const t = taskId ? await get('task', taskId) : null;
        goHash('#/routine' + (t ? '?new=' + encodeURIComponent(t.title) : ''));
        return;
      }
      case 'estimate.calib': {
        if (!slotId) { toast('要选中时间轴上的一格'); return; }
        await calibSlot(slotId).catch(() => toast('请先停止计时，或检查这条计划是否仍可修改'));
        return;
      }
      case 'timer.one': {
        if (!slotId) { goHash('#/today'); toast('回到今日，点一格再开始计时'); return; }
        const st = await runAction(() => startTimer(slotId));
        if (st) toast('已开始计时，结束时点「停止并入账」');
        return;
      }
      default:
        toast('这个动作还没有对应按钮');
    }
  }, [date]);
}
