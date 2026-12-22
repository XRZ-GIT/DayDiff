import type { TaskCycle, TaskRow, TaskTarget } from '../types';
import { addDays, addMonths, diffDays, isValidDate, monthStart, weekStart } from './date';

export const holdLabels = { later: '有空再做', waiting: '等待中', paused: '已暂停' };
export const cycleLabels = { week: '每周次数', month: '每月次数', interval: '完成后间隔', calendar: '每月固定日期' };
export const isEnded = (t: TaskRow) => !!t.deadline_completed_on || !!t.finished_book || t.state === 'done' || t.state === 'dropped';
export function lastProgress(t:TaskRow) {
  const entry = t.progress?.filter(p=>p.note || p.amount || p.reason)
    .sort((a,b) => b.date.localeCompare(a.date) || b.at.localeCompare(a.at))[0];
  if (!entry) return undefined;
  return [entry.amount && '+'+entry.amount+' '+(t.target?.unit ?? ''),entry.note || entry.reason].filter(Boolean).join(' · ');
}

export function validOptions(task: TaskRow) {
  const { cycle, target, hold, progress, alerts, finished_book } = task;
  const number = (n: number) => Number.isSafeInteger(n) && n > 0 && n <= 100000000;
  const day = (value: string) => typeof value === 'string' && isValidDate(value);
  return (finished_book == null || day(finished_book)) &&
    (task.managed_step == null || typeof task.managed_step === 'boolean') &&
    (hold == null || typeof hold.kind==='string' && Object.hasOwn(holdLabels, hold.kind) && (hold.follow == null || day(hold.follow))) &&
    (target == null || number(target.total) && typeof target.unit === 'string' && !!target.unit.trim() && target.unit.length <= 12) &&
    (cycle == null || typeof cycle.type==='string' && Object.hasOwn(cycleLabels, cycle.type) && day(cycle.start) && number(cycle.value) && cycle.value <= (cycle.type === 'calendar' ? 31 : 365)) &&
    (alerts == null || Array.isArray(alerts) && alerts.every(v => Number.isInteger(v) && v >= 0 && v <= 365)) &&
    (progress == null || Array.isArray(progress) && progress.every(p => p && day(p.date) && typeof p.at === 'string' && Number.isFinite(Date.parse(p.at)) &&
      typeof p.note === 'string' && (p.amount == null || number(p.amount)) && (!p.reason || typeof p.reason === 'string')));
}

export function targetStatus(task: TaskRow, today: string) {
  if (!task.target) return null;
  const { unit, total } = task.target;
  const value = task.progress?.reduce((sum, p) => sum + (p.amount ?? 0), 0) ?? 0;
  const left = Math.max(0, total - value);
  const days = task.due_date ? diffDays(today, task.due_date) + 1 : 0;
  const perDay = days > 0 ? Math.ceil(left / days) : 0;
  const recent = (task.progress ?? []).filter(p => p.amount && p.date <= today && p.date >= addDays(today, -6));
  const slow = perDay > 0 && new Set(recent.map(p => p.date)).size >= 3 &&
    recent.reduce((sum, p) => sum + p.amount!, 0) / new Set(recent.map(p => p.date)).size < perDay;
  return { value, total, left, unit, slow, label: value + ' / ' + total + ' ' + unit,
    hint: !left ? '数量已达成，可确认结束目标' : perDay ? '含今天，每天还需 ' + perDay + ' ' + unit +
      (slow ? ' · 高于近七天有记录日的平均进度' : '') : '还剩 ' + left + ' ' + unit };
}

// 频次只汇总已做成的不同排期。周期不自动写入日账。
export function cycleStatus(c: TaskCycle, completed: string[], book: string, monday = true) {
  const dates = completed.filter(d => d >= c.start && d <= book).sort();
  const last = dates.at(-1);
  if (c.type === 'month' || c.type === 'week') {
    const start = c.type === 'week' ? weekStart(book, monday) : monthStart(book);
    const count = dates.filter(d => d >= start).length;
    const end = c.type === 'week' ? addDays(start, 6) : addDays(addMonths(start, 1), -1);
    return { due: book >= c.start && count < c.value, label: (c.type === 'week' ? '本周 ' : '本月 ') +
      count + ' / ' + c.value + ' 次 · 至 ' + end.slice(5) };
  }
  if (c.type === 'interval') {
    const next = last ? addDays(last, c.value) : c.start;
    return { due: book >= next, label: '完成后隔 ' + c.value + ' 天 · 下次 ' + next };
  }
  const monthly = (month: string) => {
    const end = addDays(addMonths(month, 1), -1);
    const date = addDays(month, c.value - 1);
    return date > end ? end : date;
  };
  let anchor = monthStart(book > c.start ? book : c.start);
  if (monthly(anchor) < c.start || (last && last >= monthly(anchor))) anchor = addMonths(anchor, 1);
  const next = monthly(anchor);
  return { due: book >= next, label: '每月 ' + c.value + ' 日 · ' + [0,1,2].map(i => monthly(addMonths(anchor,i)).slice(5)).join(' / ') };
}

export function taskAlarms(tasks:TaskRow[], today:string) {
  const days = new Map<string,Map<string,string>>();
  function include(date:string, task:TaskRow, text:string) {
    if (date < today) return;
    const group = days.get(date) ?? new Map<string,string>();
    const key = 'task:'+task.id;
    group.set(key, (group.get(key) ?? task.title)+' · '+text);
    days.set(date,group);
  }
  for (const task of tasks) {
    if (isEnded(task)) continue;
    if (task.hold?.follow) include(task.hold.follow,task,'跟进');
    if (task.due_date) for (const n of new Set(task.alerts)) {
      include(addDays(task.due_date,-n),task,n ? n+' 天后截止' : '今天截止');
    }
  }
  return [...days].map(([date,group]) => ({
    date, ids:[...group.keys()].sort(), key:'management:'+date, at:new Date(date+'T09:00:00').getTime(),
    title:group.size+' 件事务需要留意', body:[...group.values()].slice(0,3).join('；'),
  }));
}

export function recognizeGoal(text: string, date: string): { target?: TaskTarget; cycle?: TaskCycle } | undefined {
  const value = (n: string) => Number(n) || '零一二三四五六七八九十'.indexOf(n);
  const cadence = /每(周|月)[^\d零一二三四五六七八九十]*([1-9]\d?|[一二三四五六七八九十])\s*次/.exec(text);
  if (cadence) return { cycle: { type: cadence[1] === '周' ? 'week' : 'month', value: value(cadence[2]), start: date } };
  const interval = /(?:完成后|做完后|每)隔\s*(\d{1,3})\s*天/.exec(text);
  if (interval && +interval[1] > 0 && +interval[1] <= 365) return { cycle: {type: 'interval', value:+interval[1], start:date} };
  const monthly = /每月\s*(\d{1,2})\s*[日号]/.exec(text);
  if (monthly && +monthly[1] > 0 && +monthly[1] <= 31) return { cycle: {type:'calendar', value:+monthly[1], start:date} };
  if (/每[天周月]|[今明后]天|[上下]午|\d{1,2}[:：点]/.test(text)) return;
  const quantity = /(?:读完|读|阅读|写完|完成|刷|跑步|背)\s*([1-9]\d{0,7})\s*(页|道|个|字|公里|章|篇)/.exec(text);
  if (quantity) return { target: { total:+quantity[1], unit:quantity[2] } };
}
