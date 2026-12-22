import { confirmConflict } from '../ui/decision';
/**
 * 「没占时间格的事」（design §3.5）。两种：连钟点都没有（明天要开会）、只有钟点（下午两点开会）。
 * 后者在这里排不成一块——它没有区间。行首把 14:00 写出来就够了，
 * 会开多久是散会之后才知道的事，所以主行只给「记多久」，不给「预计几分钟」。
 */
import { useState } from 'react';
import { lastProgress } from '../core/management';
import { startTimer, cancelTimer } from '../db/day';
import { FinishGoal } from './DeadlineTasks';
import { CalendarPlus, ChevronDown, Trash2 } from 'lucide-react';
import type { ListRow } from '../db/day';
import { scheduleConflict } from '../db/timeline';
import { dayView, pinSlot, purgeSlot, recordListLog, todayLedger, validManualLogMinutes } from '../db/day';
import { addDays, dayWord, formatDuration, parseHM } from '../core/date';
import { isPlanDone } from '../core/plan';
import { bucketClass, bucketLabel, planStatusLabel, StateMark } from './TimeAxis';
import { shiftPlan } from './actions';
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
  active?: string;
  ages: ReadonlyMap<string, number>;
  pins: string[];
  onPin?: (row: ListRow) => void;
  onMove?: (row: ListRow) => void;
  wall: string;
  onPromote: (row: ListRow) => void;
}

export function ListTrack({ rows, date, settled, misses, ages, active, pins, onPin, onMove, wall, onPromote }: ListTrackProps) {
  const [open, setOpen] = useState<string | null>(null);
  const [panel, setPanel] = useState<'time' | 'settings' | null>(null);
  const [custom, setCustom] = useState('');
  const [saving, setSaving] = useState(false);
  const [pending, setPending] = useState<{ id: string; action: 'done' | 'shift' } | null>(null);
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
  async function savePlan(id: string, action: 'done' | 'shift', save: () => Promise<boolean>) {
    if (pending) return;
    setPending({ id, action });
    try { if (await save()) setOpen(current => current === id ? null : current); }
    finally { setPending(null); }
  }
  return (
      <ul className="track task-group">
        {rows.map(r => {
          const pinned = r.slot.start_time != null;
          const running = active === r.slot.id;
          const openRow = open === r.slot.id;
          const title = r.task?.title ?? r.item?.title ?? '没绑事务的时段';
          const age = ages.get(r.slot.id) ?? 0;
          const due = r.task?.due_date;
          const goal = r.task?.deadline_tracked && !r.task.deadline_completed_on ? r.task : null;
          const doneLabel = goal || r.task?.target || r.task?.cycle ? '完成本次' : '标记完成';
          const top = pins.includes(r.slot.id);
          const state = r.item?.bucket ?? 'unknown';
          const done = isPlanDone(state);
          const judged = state !== 'unknown';
          const missed = done ? 0 : misses.get(r.slot.task_id ?? '') ?? 0;
          const shifts = done ? 0 : r.task?.shift_count ?? 0;
          const entry = { plan_slot_id: r.slot.id, task_id: r.slot.task_id, title };
          const detailsId = 'plan-details-' + r.slot.id;
          const pendingAction = pending?.id === r.slot.id ? pending.action : null;
          const markDone = ({ currentTarget }: React.MouseEvent<HTMLButtonElement>) =>
            void savePlan(r.slot.id, 'done', () => rule(entry, date, 'done', currentTarget));
          return <li key={r.slot.id} id={'plan-' + r.slot.id} tabIndex={-1} className="track__item card" data-done={done || undefined}
              data-level={!done ? r.slot.priority : undefined} aria-busy={pendingAction !== null}>
              <div className="track__row">
                <div className="track__summary">
                  {canOpen ? <button className="track__title task-title" type="button" aria-expanded={openRow}
                    aria-controls={openRow ? detailsId : undefined}
                    onClick={() => { setCustom(''); setPanel(null); setOpen(openRow ? null : r.slot.id); }}>
                    <strong>{title}</strong><ChevronDown size={15} aria-hidden="true" className={openRow ? 'rot' : undefined} />
                  </button> : <strong className="task-title">{title}</strong>}
                  {(pinned || !!r.slot.minutes || !!r.item?.actual_min || (r.slot.shifted_from_id && shifts < 2 && !done && age < 3) || state === 'early' || state === 'overrun') && <div className="track__meta meta">
                    {[
                      pinned ? r.slot.start_time + ' 起' : null,
                      r.slot.minutes ? '计划 ' + formatDuration(r.slot.minutes) : null,
                      r.item?.actual_min ? '实录 ' + formatDuration(r.item.actual_min) : null,
                      state === 'early' || state === 'overrun' ? bucketLabel(state) : null,
                      r.slot.shifted_from_id && shifts < 2 && !done && age < 3 ? '由前次顺延' : null,
                    ].filter(Boolean).join(' · ')}
                  </div>}
                  <div className="track__marks row wrap">
                    {top && !done && <span className="meta">置顶</span>}
                    {!done && <PriorityMark priority={r.slot.priority} />}
                    {!done && due && <span className={'meta' + (due <= wall ? ' warn-line' : '')}>
                      {due === wall ? '今天截止' : due.slice(5) + (due < wall ? ' 已过期' : ' 截止')}</span>}
                    {!done && (openRow || !due) && <MissMark count={missed} />}
                    {!done && (openRow || !due && missed < 2) && (age >= 3
                      ? <span className="meta queue-age">{'搁置 ' + age + ' 天'}</span>
                      : <ShiftMark count={shifts} />)}
                    {openRow && age >= 3 && <ShiftMark count={shifts} />}
                  </div>
                </div>
                {running ? <span className="meta">计时中</span> : !future && (judged
                  ? <span className={'track__result track__badge ' + (done ? 'plan-status--done' : 'track__status ' + bucketClass(state))}>
                    <StateMark bucket={done ? 'done' : state} />{planStatusLabel(state)}
                  </span>
                  : <button className="btn btn--quiet track__result" type="button" onClick={markDone} disabled={!!pending}
                    aria-label={doneLabel + '：' + title}>
                    {pendingAction === 'done' ? '保存中…' : doneLabel}
                  </button>)}
              </div>
              {openRow && (
                <div className="track__edit" id={detailsId}>
                  {r.task && lastProgress(r.task) && <p className="meta task-title">上次进展 · {lastProgress(r.task)}</p>}
                  <div className="row wrap track__links">
                    {!active && date === book && !settled && !judged && <button className="btn btn--sm" onClick={async()=>{
                      const st = await startTimer(r.slot.id);
                      if (st) await undoable('已开始计时',()=>cancelTimer(st)); else toast('请检查当前计时');
                    }}>计时</button>}
                    {r.task && !future && <a className="btn btn--sm" href={'#/tasks?id='+encodeURIComponent(r.task.id)+'&progress=1&d='+date}>记进展</a>}
                    {!running && canEdit && !judged && <button className="btn btn--sm" disabled={!!pending}
                      onClick={() => void savePlan(r.slot.id, 'shift', () => shiftPlan(r.slot.id, nextDate, title))}>
                      {pendingAction === 'shift' ? '顺延中…' : '顺延到' + nextWord}</button>}
                    {r.task && <a className="btn btn--sm btn--text" href={'#/tasks?id='+encodeURIComponent(r.task.id)}>详情</a>}
                  </div>
                  {running && <p className="meta">请先停止或取消计时，再调整排期。</p>}
                  {!running && goal && date === book && !settled && <div className="row wrap gap8">
                    <span className="meta">完成本次只记录今天的进度。</span>
                    <FinishGoal task={goal} book={date} disabled={!!pending || saving} onFinished={() => setOpen(null)} />
                  </div>}
                  <div className="row wrap track__links">
                    {onPin && <button className="btn btn--sm btn--text" onClick={() => onPin(r)}>{top ? '取消置顶' : '置顶'}</button>}
                    {onMove && !top && <button className="btn btn--sm btn--text" onClick={() => onMove(r)}>同级提前</button>}
                    {!running && !future && judged && !done && <button className="btn btn--sm btn--quiet" type="button" onClick={markDone} disabled={!!pending}>
                      {pendingAction === 'done' ? '保存中…' : doneLabel}</button>}
                    {!running && !future && <button className="btn btn--sm btn--text" type="button" aria-expanded={panel === 'time'}
                      aria-controls={panel === 'time' ? detailsId + '-time' : undefined} onClick={() => setPanel(panel === 'time' ? null : 'time')}>
                      记用时<ChevronDown size={13} aria-hidden="true" className={panel === 'time' ? 'rot' : undefined} />
                    </button>}
                    {!running && !settled && <button className="btn btn--sm btn--text" type="button" aria-expanded={panel === 'settings'}
                      aria-controls={panel === 'settings' ? detailsId + '-settings' : undefined} onClick={() => setPanel(panel === 'settings' ? null : 'settings')}>
                      编辑描述和排期<ChevronDown size={13} aria-hidden="true" className={panel === 'settings' ? 'rot' : undefined} />
                    </button>}
                  </div>
                  {!running && !future && panel === 'time' && <div className="track__group" id={detailsId + '-time'}>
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
                  {!running && !settled && panel === 'settings' && <div className="track__group track__settings" id={detailsId + '-settings'}>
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
                              try {
                                const conflict = value && scheduleConflict(await dayView(date), value, null, r.slot.id);
                                if (conflict && !await confirmConflict(conflict)) return;
                                const undo = await runAction(() => pinSlot(r.slot.id, value ? parseHM(value) : null));
                                await undoable(value ? '已钉在 ' + value + '，没定多久' : '已改回不定时段', undo);
                              } catch { toast('无法修改开始时间，请检查计时状态或重复排期'); }
                            }}
                          />
                        </label>
                      </div>}
                      {canEdit && <div className="row wrap gap8">
                        <button className="btn btn--sm btn--quiet" type="button" onClick={() => { setOpen(null); onPromote(r); }}>
                          <CalendarPlus size={13} aria-hidden="true" />给它一段时间
                        </button>

                        <button className="btn btn--sm btn--text track__delete" type="button" disabled={!!pending} onClick={async () => {
                          const deleted = await runAction(() => purgeSlot(r.slot.id));
                          setOpen(null);
                          if (deleted) await undoable('已删掉这条计划', deleted.revert);
                          else toast('这条计划已结账或已删除');
                        }}><Trash2 size={13} aria-hidden="true" />删掉</button>
                      </div>}
                  </div>}
                </div>
              )}
            </li>;
        })}
      </ul>
  );
}
