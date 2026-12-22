import { addDays, dayKeyFor, localISODate, weekdayOf, weekStart } from '../core/date';
import { resetIndexCache } from '../kb/query';
import type { RoutineRow, TaskRow } from '../types';
import { asSlot, DEFAULT_SETTINGS, type Rows } from './db';
import { restoreSnapshot, SNAPSHOT_APP, SNAPSHOT_VERSION } from './portable';

/** 重置时用一小份相对当前日期的示例替换账本。外观存在 localStorage。 */
export async function resetToExamples(now = new Date()) {
  const created_at = now.toISOString();
  const stamps = { created_at, updated_at: created_at };
  const today = localISODate(now);
  const ledger = dayKeyFor(now, Number(DEFAULT_SETTINGS.day_cut_hour));

  function task(id: string, title: string, dueIn?: number): TaskRow {
    return {
      id: 'example-' + id, title, notes: null, state: 'ready', origin: 'manual', shift_count: 0,
      concreteness: 1, deliverable: null, first_step: null, estimate_min: null,
      due_date: dueIn === undefined ? null : addDays(today, dueIn), deadline_tracked: dueIn !== undefined,
      routine_id: null, parent_id: null, aspect: null, verb_class: null, text_fp: null, entity: null, ...stamps,
    };
  }

  const report = task('report', '整理课程报告初稿');
  const materials = task('materials', '归还借阅资料');
  const agenda = task('agenda', '发会议议程');
  const routine: RoutineRow = {
    id: 'example-reading', title: '读书会', category: 'meeting', location: '图书馆',
    weekdays: [weekdayOf(today)], week_parity: 'all', rrule: null, start_time: '20:00', end_time: '20:45',
    start_date: today, end_date: null, cancel_dates: [], move_dates: {}, overrides: {}, color: null,
    locked: 0, preset_id: null, source: 'manual', external_id: null, archived_at: null, ...stamps,
  };
  const plan = { date: ledger, routine_id: null, end_time: null, due_hint: null, minutes: null, source: 'manual', confirmed: 0, ...stamps } as const;
  const rows = {
    task: [task('sign-up', '提交活动报名材料', 2), task('notes', '归档这一阶段的学习笔记', 9), report, materials, agenda],
    routine: [routine],
    plan_slot: [
      asSlot({ ...plan, id: 'example-report-plan', task_id: report.id, priority: 'must', start_time: '14:00', end_time: '15:00', minutes: 60, planned_mode: 'timed' }),
      asSlot({ ...plan, id: 'example-materials-plan', task_id: materials.id, priority: 'important', start_time: null, planned_mode: 'list' }),
      asSlot({ ...plan, id: 'example-agenda-plan', task_id: agenda.id, start_time: null, planned_mode: 'list' }),
    ],
    setting: Object.entries({ ...DEFAULT_SETTINGS, anchor_date: weekStart(today), demo_seeded: 'initial' })
      .map(([key, value]) => ({ key, value })),
  } satisfies Partial<{ [K in keyof Rows]: Rows[K][] }>;

  await restoreSnapshot({
    app: SNAPSHOT_APP, version: SNAPSHOT_VERSION, exported_at: created_at, kb_version: '0', counts: {}, rows,
  }, undefined, true);
  resetIndexCache();
}
