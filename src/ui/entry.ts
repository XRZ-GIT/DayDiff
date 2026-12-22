import type { DayBlock } from '../db/day';
import type { LogEntryRow, PlanSlotRow, TaskRow } from '../types';
import type { EntryMode, Range } from '../core/timeline';

export interface Entry {
  mode: EntryMode;
  picked?: boolean;
  framed?: boolean;
  start?: number;
  minutes?: number;
  slot?: PlanSlotRow;
  task?: Pick<TaskRow, 'id' | 'title'>;
  title?: string;
  log?: LogEntryRow;
  routine?: string | null;
  priority?: PlanSlotRow['priority'];
  remind?: string;
}
export interface AdvancedEntry {
  taskId?: string;
  text: string;
  target: import('../core/quicklog').PlanTarget;
  priority: PlanSlotRow['priority'];
  remind?: string;
}
export type Highlight = { id: string; date: string; stamp: number };
export type Preview = Range & { title: string; mode: EntryMode };
export function fromBlock(b: DayBlock, mode: EntryMode): Entry {
  return { mode, start: b.start, minutes: b.end - b.start, title: b.log?.note?.trim() || b.title,
    task: b.task_id ? { id: b.task_id, title: b.title } : undefined,
    slot: mode === 'plan' ? b.slot : undefined, routine: b.routine_id ?? b.slot?.routine_id,
    log: b.log };
}
