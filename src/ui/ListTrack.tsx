/**
 * 「没占时间格的事」（design §3.5）。两种：连钟点都没有（明天要开会）、只有钟点（下午两点开会）。
 * 后者在这里排不成一块——它没有区间。行首把 14:00 写出来就够了，
 * 会开多久是散会之后才知道的事，所以主行只给「记多久」，不给「预计几分钟」。
 */
import { Fragment, useState } from 'react';
import { CalendarPlus, Check, ChevronDown, Trash2 } from 'lucide-react';
import type { ListRow } from '../db/day';
import { pinSlot, purgeSlot, recordListLog, shiftSlotToDate, todayLedger, validManualLogMinutes } from '../db/day';
import { addDays, dayWord, formatDuration, parseHM } from '../core/date';
import { executionGroup, isPlanDone, priorityRank } from '../core/plan';
import { bucketClass, bucketLabel, StateMark } from './TimeAxis';
import { DescEdit, editDesc, rule } from './JudgeCard';
import { runAction } from './live';
import { toast, undoable } from './toast';
import { EditMustReminder, EditPlanPriority, MissMark, PriorityMark, ShiftMark } from './PlanPriority';

const QUICK_MIN = [15, 30, 45, 60, 90];

export interface ListTrackProps {
  rows: ListRow[];
  date: string;
  settled: boolean;
  misses: ReadonlyMap<string, number>;
  completedLast?: boolean;
  onPromote: (row: ListRow) => void;
}

function compareRows(a: ListRow, b: ListRow, completedLast: boolean): number {
  const priority = priorityRank(a.slot) - priorityRank(b.slot);
  if (!completedLast) return priority;
  const group = executionGroup(a.item?.bucket) - executionGroup(b.item?.bucket);
  return group || priority || (b.task?.shift_count ?? 0) - (a.task?.shift_count ?? 0);
}

export function ListTrack({ rows, date, settled, misses, completedLast = false, onPromote }: ListTrackProps) {
  const [open, setOpen] = useState<string | null>(null);
  const [panel, setPanel] = useState<'time' | 'settings' | null>(null);
  const [custom, setCustom] = useState('');
  const [saving, setSaving] = useState(false);
  if (!rows.length) return null;
  const book = todayLedger();
  const future = date > book;
  const canEdit = date >= book && !settled;
  const customMinutes = Number(custom);
  const validCustom = /^\d+$/.test(custom) && validManualLogMinutes(customMinutes);

  /** 散了／做完了 → 只写一条实录，计划那格的时长不动（11-24 用户口径） */
  const logIt = async (r: ListRow, minutes: number) => {
    if (saving || !validManualLogMinutes(minutes)) return;
    setSaving(true);
    try {
      const res = await runAction(() => recordListLog(r, minutes));
      if (!res) { toast('这段时间还没结束，结束后再记。'); return; }
      setOpen(null);
      await undoable('已记下这次 ' + formatDuration(minutes) + '（计划那格没动）', res.revert);
    } catch {
      toast('这次没记下来，请再试一次');
    } finally {
      setSaving(false);
    }
  };

  const nextDate = addDays(date, 1);
  const nextWord = dayWord(nextDate, book);
  const canOpen = !future || canEdit;
  const orderedRows = [...rows].sort((a, b) => compareRows(a, b, completedLast));
  const completedStart = completedLast && !future ? orderedRows.findIndex(row => isPlanDone(row.item?.bucket)) : -1;
  return (
      <ul className="track">
        {orderedRows.map((r, index) => {
          const pinned = r.slot.start_time != null;
          const openRow = open === r.slot.id;
          const title = r.task?.title ?? '没绑事务的时段';
          const state = r.item?.bucket ?? 'unknown';
          const done = isPlanDone(state);
          const judged = state !== 'unknown';
          const missed = done ? 0 : misses.get(r.slot.task_id ?? '') ?? 0;
          const shifts = done ? 0 : r.task?.shift_count ?? 0;
          const entry = { plan_slot_id: r.slot.id, task_id: r.slot.task_id };
          const detailsId = 'plan-details-' + r.slot.id;
          const markDone = () => {
            if (openRow) setOpen(null);
            void rule(entry, date, 'done');
          };
          return <Fragment key={r.slot.id}>
            {index === completedStart && <li className="track__completed meta" role="presentation">已完成 {orderedRows.length - completedStart} 件</li>}
            <li id={'plan-' + r.slot.id} tabIndex={-1} className="track__item card" data-done={done || undefined}>
              <div className="track__row">
                <div className="track__summary">
                  {canOpen ? <button className="track__title task-title" type="button" aria-expanded={openRow}
                    aria-controls={openRow ? detailsId : undefined}
                    onClick={() => { setCustom(''); setPanel(null); setOpen(openRow ? null : r.slot.id); }}>
                    <strong>{title}</strong><ChevronDown size={15} aria-hidden="true" className={openRow ? 'rot' : undefined} />
                  </button> : <strong className="task-title">{title}</strong>}
                  {(pinned || !!r.slot.minutes || !!r.item?.actual_min || r.slot.shifted_from_id) && <div className="track__meta meta">
                    {[
                      pinned ? r.slot.start_time + ' 起' : null,
                      r.slot.minutes ? '计划 ' + formatDuration(r.slot.minutes) : null,
                      r.item?.actual_min ? '实录 ' + formatDuration(r.item.actual_min) : null,
                      r.slot.shifted_from_id && shifts < 2 && !done ? '由前次顺延' : null,
                    ].filter(Boolean).join(' · ')}
                  </div>}
                  <div className="track__marks row wrap">
                    {!future && !judged && <span className={'chip chip-sm track__status ' + bucketClass(state)}>{bucketLabel(state)}</span>}
                    {!done && <PriorityMark priority={r.slot.priority} />}
                    <ShiftMark count={shifts} />
                    <MissMark count={missed} />
                  </div>
                </div>
                {!future && (judged
                  ? <span className={'btn track__result ' + (done ? 'btn--done' : 'track__status ' + bucketClass(state))} role="status">
                    <StateMark bucket={state} />{bucketLabel(state)}
                  </span>
                  : <button className="btn btn--quiet track__result" type="button" onClick={markDone}>
                    <Check size={13} aria-hidden="true" />做了
                  </button>)}
              </div>
              {openRow && (
                <div className="track__edit" id={detailsId}>
                  <div className="row wrap track__links">
                    {!future && judged && !done && <button className="btn btn--sm btn--quiet" type="button" onClick={markDone}>做了</button>}
                    {!future && <button className="btn btn--sm btn--text" type="button" aria-expanded={panel === 'time'}
                      aria-controls={panel === 'time' ? detailsId + '-time' : undefined} onClick={() => setPanel(panel === 'time' ? null : 'time')}>
                      记用时<ChevronDown size={13} aria-hidden="true" className={panel === 'time' ? 'rot' : undefined} />
                    </button>}
                    {!settled && <button className="btn btn--sm btn--text" type="button" aria-expanded={panel === 'settings'}
                      aria-controls={panel === 'settings' ? detailsId + '-settings' : undefined} onClick={() => setPanel(panel === 'settings' ? null : 'settings')}>
                      编辑描述和排期<ChevronDown size={13} aria-hidden="true" className={panel === 'settings' ? 'rot' : undefined} />
                    </button>}
                  </div>
                  {!future && panel === 'time' && <div className="track__group" id={detailsId + '-time'}>
                      <div className="track__presets" role="group" aria-label="快捷记录实际用时">
                        {QUICK_MIN.map(m => (
                          <button key={m} className="btn btn--sm" type="button" disabled={saving} aria-label={m + ' 分钟'}
                            onClick={() => void logIt(r, m)}>{m} 分</button>
                        ))}
                      </div>
                      <form className="track__log row" onSubmit={event => {
                        event.preventDefault();
                        if (validCustom) void logIt(r, customMinutes);
                      }}>
                        <input className="input num track__custom" inputMode="numeric" aria-label="实际花了多少分钟"
                          placeholder="其他分钟" value={custom} aria-invalid={!!custom && !validCustom}
                          onChange={e => setCustom(e.target.value)} />
                        <button className="btn btn--sm" type="submit" disabled={saving || !validCustom}>记下</button>
                      </form>
                      {custom && !validCustom && <p className="meta warn-line" role="status">请输入 1 至 1440 分钟。</p>}
                  </div>}
                  {!settled && panel === 'settings' && <div className="track__group track__settings" id={detailsId + '-settings'}>
                      <div><DescEdit value={title} onSave={text => editDesc({ task_id: r.task?.id, slot_id: r.slot.id }, text)} /></div>
                      {canEdit && <div className="row wrap gap8 track__fields">
                        <EditPlanPriority slot={r.slot} />
                        <EditMustReminder slot={r.slot} />
                        <label className="field field--sm">
                          <span className="field__label">几点开始</span>
                          <input
                            className="input num" type="time" value={r.slot.start_time ?? ''}
                            onChange={async e => {
                              const value = e.target.value;
                              const undo = await runAction(() => pinSlot(r.slot.id, value ? parseHM(value) : null));
                              if (undo) await undoable(value ? '已钉在 ' + value + '，没定多久' : '已改回不定时段', undo);
                            }}
                          />
                        </label>
                      </div>}
                      {canEdit && <div className="row wrap gap8">
                        {!pinned && <button className="btn btn--sm btn--quiet" type="button" onClick={() => { setOpen(null); onPromote(r); }}>
                          <CalendarPlus size={13} aria-hidden="true" />给它一段时间
                        </button>}
                        <button className="btn btn--sm btn--quiet" type="button" onClick={async () => {
                          const shift = await runAction(() => shiftSlotToDate(r.slot.id, nextDate));
                          setOpen(null);
                          if (shift) await undoable('已顺延到' + nextWord, shift.revert);
                          else toast('这条排期无法顺延，请查看目标日的计划。');
                        }}>顺延到{nextWord}</button>
                        <button className="btn btn--sm btn--text track__delete" type="button" onClick={async () => {
                          const deleted = await runAction(() => purgeSlot(r.slot.id));
                          setOpen(null);
                          if (deleted) await undoable('已删掉这条计划', deleted.revert);
                          else toast('这条计划已结账或已删除');
                        }}><Trash2 size={13} aria-hidden="true" />删掉</button>
                      </div>}
                  </div>}
                </div>
              )}
            </li>
          </Fragment>;
        })}
      </ul>
  );
}
