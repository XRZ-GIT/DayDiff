import { addDays, dayKeyFor, diffDays, isValidDate } from '../core/date';
import { all, settingGet, transact } from './db';

const KEY = 'ledger_return';
export interface ReturnState { book: string; previous: string; through: string; dismissed: boolean }

function parse(value?: string | null): ReturnState | null {
  try {
    const row = JSON.parse(value || 'null');
    if (row && isValidDate(row.book) && isValidDate(row.previous) && row.previous <= row.book &&
      (row.through === '' || isValidDate(row.through) && row.through < row.book)) return row;
  } catch { /* 旧备份没有可用的访问记录 */ }
  return null;
}

export const returnState = async () => parse(await settingGet(KEY));

// 旧版本没有访问日期。只从实际活动推断，不能用未来的排期日期或日常模板。
async function lastActivity(book: string) {
  const [slots, logs, outcomes, reports, tasks, events, cut] = await Promise.all([
    all('plan_slot'), all('log_entry'), all('outcome'), all('diff_report'), all('task'), all('constraint_event'), settingGet('day_cut_hour'),
  ]);
  const dates = [...logs, ...events, ...outcomes.filter(o => o.decided_by === 'user'), ...reports.filter(r => r.confirmed_at)]
    .map(row => row.date);
  for (const row of [...slots.filter(s => s.source !== 'routine' && !s.shifted_from_id), ...tasks]) {
    if (Number.isFinite(Date.parse(row.created_at))) dates.push(dayKeyFor(row.created_at, Number(cut ?? 4)));
    else if ('date' in row) dates.push(row.date);
  }
  for (const task of tasks) {
    if (task.deadline_completed_on) dates.push(task.deadline_completed_ledger ?? task.deadline_completed_on);
    if (task.finished_book) dates.push(task.finished_book);
    for (const entry of task.progress ?? []) dates.push(entry.date);
  }
  return dates.filter(d => isValidDate(d) && d <= book).sort().at(-1) ?? book;
}

export async function enterBook(book: string, dismiss = false): Promise<ReturnState> {
  const known = await returnState();
  if (!dismiss && known?.book === book) return known;
  const fallback = known?.book ?? await lastActivity(book);
  return transact(['setting'], 'readwrite', async tx => {
    const store = tx.objectStore('setting');
    const old = parse((await store.get(KEY))?.value);
    if (old && old.book > book) {
      // 调整日切时间或时区后，以当前账本为准，不能让归档覆盖今天。
      const state = { book, previous: book, through: old.through >= book ? addDays(book, -1) : old.through, dismissed: false };
      await store.put({ key: KEY, value: JSON.stringify(state) });
      return state;
    }
    const previous = old?.book === book ? old.previous : old?.book ?? fallback;
    const through = dismiss || diffDays(previous, book) >= 4 ? addDays(book, -1) : old?.through ?? '';
    const state = { book, previous, through, dismissed: dismiss || (old?.book === book && old.dismissed) };
    await store.put({ key: KEY, value: JSON.stringify(state) });
    return state;
  });
}
