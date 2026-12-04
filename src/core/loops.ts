// 「欠着要办的」那一列怎么说：判据在 db/diff.ts:openLoops，这里只把那条事实翻成人话（core 不碰库）。
// 三个要求都来自用户 11-26 的原话：没做完的事要有去处、这两天要完成的事得看得见、没时间的事按事情算。
import { addDays, diffDays } from './date';

export type LoopStatus = 'partial' | 'missed' | 'unsettled' | 'never' | 'due' | 'overdue';

export interface LoopItem {
  key: string;
  /** 有格子＝曾经排过：挪动要走「顺延」，欠过的痕迹留在原日 */
  slot_id: string | null;
  task_id: string | null;
  title: string;
  /** 排在哪本账；null = 从没排过 */
  date: string | null;
  /** 计划时长，0 = 没定时长（那就只能按件说，见 §4.4 的件数口径） */
  min: number;
  status: LoopStatus;
  due_date: string | null;
  shift_count: number;
}

const short = (d: string) => d.slice(5).replace('-', '/');

/**
 * 这一行为什么在这儿。
 * 「没判定」和「没做成」必须分开写：前者是账没结，后者是事实，混成一句就是替用户下结论。
 */
export function loopNote(it: LoopItem, book: string): string {
  if (it.status === 'overdue' && it.due_date) return '过期 ' + Math.max(1, diffDays(it.due_date, book)) + ' 天';
  if (it.status === 'due' && it.due_date) return it.due_date === book ? '今天到期' : '明天到期';
  if (!it.date) return '还没排过';
  const at = short(it.date);
  if (it.status === 'partial') return '排在 ' + at + ' 没做完';
  return it.status === 'missed' ? '排在 ' + at + (it.min > 0 ? ' 没做' : ' 没做成') : '排在 ' + at + ' 没判定';
}

/** 一句/main 按钮：排过的是「挪」，没排过的是「排」——两个动作在库里写的行不一样 */
export const loopPrimary = (it: LoopItem): 'shift' | 'place' => (it.slot_id ? 'shift' : 'place');

/** 折叠时先给哪几行：过期与到期最赶，其次才是历史欠账 */
export function loopsTop(rows: LoopItem[], n = 4): LoopItem[] {
  return [...rows].slice(0, n);
}

/** 顶部那一行的计数：说得清「为什么是这两天」，也免得整列空着像坏了 */
export function loopsSummary(rows: LoopItem[], book: string): string {
  const due = rows.filter(r => r.status === 'due' || r.status === 'overdue').length;
  const owed = rows.filter(r => r.slot_id && r.status !== 'unsettled').length;
  const idle = rows.filter(r => r.status === 'unsettled').length;
  const parts = [];
  if (owed) parts.push('没做成 ' + owed);
  if (due) parts.push('到期 ' + due);
  if (idle) parts.push('没判定 ' + idle);
  const never = rows.length - owed - due - idle;
  if (never > 0) parts.push('没排 ' + never);
  return parts.join(' · ') + '（截至 ' + short(addDays(book, 1)) + '）';
}
