/**
 * 「没占时间格的事」（design §3.5）。两种：连钟点都没有（明天要开会）、只有钟点（下午两点开会）。
 * 后者在这里排不成一块——它没有区间。行首把 14:00 写出来就够了，
 * 会开多久是散会之后才知道的事，所以主行只给「记多久」，不给「预计几分钟」。
 */
import { useState } from 'react';
import { CalendarPlus, Check, MoreHorizontal, Trash2 } from 'lucide-react';
import type { ListRow } from '../db/day';
import { pinSlot, purgeSlot, recordListLog, shiftSlotToDate, todayLedger, validManualLogMinutes } from '../db/day';
import { addDays, dayWord, formatDuration, parseHM } from '../core/date';
import { bucketClass, bucketLabel } from './TimeAxis';
import { DescEdit, editDesc, rule } from './JudgeCard';
import { runAction } from './live';
import { toast, undoable } from './toast';
import { EditMustReminder, EditPlanPriority, MissMark, PriorityMark, priorityRank } from './PlanPriority';

const QUICK_MIN = [15, 30, 45, 60, 90];

export interface ListTrackProps {
  rows: ListRow[];
  date: string;
  settled: boolean;
  misses: ReadonlyMap<string, number>;
  onPromote: (row: ListRow) => void;
}

const DONE = ['done', 'overrun', 'early'];

export function ListTrack({ rows, date, settled, misses, onPromote }: ListTrackProps) {
  const [open, setOpen] = useState<string | null>(null);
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

  return (
    <>
      <ul className="track card">
        {[...rows].sort((a, b) => priorityRank(a.slot) - priorityRank(b.slot)).map(r => {
          const pinned = r.slot.start_time != null;
          const openRow = open === r.slot.id;
          const title = r.task?.title ?? '没绑事务的时段';
          const done = !!r.item && DONE.includes(r.item.bucket);
          const missed = done ? 0 : misses.get(r.slot.task_id ?? '') ?? 0;
          const entry = { plan_slot_id: r.slot.id, task_id: r.slot.task_id };
          return (
            <li key={r.slot.id} id={'plan-' + r.slot.id} tabIndex={-1} className="track__item" data-priority={r.slot.priority}>
              <div className="track__row row">
                <span className="grow col gap0">
                  <span className="block--title task-title">{title}</span>
                  <span className="meta">
                    {pinned ? r.slot.start_time + ' 起 · 没定多久' : r.slot.minutes ? formatDuration(r.slot.minutes) : '没写时长，也不用写'}
                  </span>
                  {(priorityRank(r.slot) < 2 || missed >= 2) && <span className="row wrap gap8">
                    <PriorityMark priority={r.slot.priority} />
                    <MissMark count={missed} />
                  </span>}
                </span>
              </div>
              <div className="track__actions row wrap gap8">
                {!future && (done
                  ? <span className={'chip chip-sm ' + bucketClass(r.item!.bucket)}><Check size={14} aria-hidden="true" />{bucketLabel(r.item!.bucket)}</span>
                  : <button className="btn btn--sm" type="button" onClick={() => void rule(entry, date, 'done')}><Check size={15} aria-hidden="true" />做了</button>)}
                {!future && r.item && !done && r.item.bucket !== 'unknown' && <span className={'chip chip-sm ' + bucketClass(r.item.bucket)}>{bucketLabel(r.item.bucket)}</span>}
                {!settled && <DescEdit value={title} onSave={text => editDesc({ task_id: r.task?.id, slot_id: r.slot.id }, text)} />}
                {(!future || canEdit) && <button className="btn btn--sm btn--quiet" type="button" aria-expanded={openRow}
                  onClick={() => { setCustom(''); setOpen(openRow ? null : r.slot.id); }}>
                  <MoreHorizontal size={15} aria-hidden="true" />{openRow ? '收起' : future ? '更多动作' : '记多久或改判'}
                </button>}
              </div>
              {openRow && (
                <div className="track__edit col gap8">
                  {!future && <div className="row wrap gap8">
                    {QUICK_MIN.map(m => (
                      <button key={m} className="btn btn--sm" type="button" disabled={saving} onClick={() => void logIt(r, m)}>{m} 分钟</button>
                    ))}
                    <input
                      className="input num track__custom"
                      inputMode="numeric"
                      aria-label="实际花了多少分钟"
                      placeholder="手动"
                      value={custom}
                      aria-invalid={!!custom && !validCustom}
                      onChange={e => setCustom(e.target.value)}
                    />
                    <button className="btn btn--sm" type="button" disabled={saving || !validCustom} onClick={() => void logIt(r, customMinutes)}>记下</button>
                  </div>}
                  {!future && custom && !validCustom && <p className="meta warn-line" role="status">请输入 1 至 1440 分钟。</p>}
                  <div className="row wrap gap8">
                    {canEdit && <EditPlanPriority slot={r.slot} />}
                    {canEdit && <EditMustReminder slot={r.slot} />}
                    {canEdit && <label className="field field--sm">
                      <span className="field__label">几点开始</span>
                      <input
                        className="input num" type="time" value={r.slot.start_time ?? ''}
                        onChange={async e => {
                          const v = e.target.value;
                          const undo = await runAction(() => pinSlot(r.slot.id, v ? parseHM(v) : null));
                          if (undo) await undoable(v ? '已钉在 ' + v + '，没定多久' : '已改回不定时段', undo);
                        }}
                      />
                    </label>}
                    {!future && <button className="btn btn--sm btn--quiet" type="button" aria-pressed={r.item?.bucket === 'partial'}
                      onClick={() => void rule(entry, date, 'partial')}>没做完</button>}
                    {!future && <button className="btn btn--sm btn--quiet" type="button" onClick={() => void rule(entry, date, 'missed')}>没做</button>}
                    {!future && <button className="btn btn--sm btn--quiet" type="button" onClick={() => void rule(entry, date, 'excluded')}>这次不算</button>}
                    {canEdit && !pinned && (
                      <button className="btn btn--sm btn--quiet" type="button" onClick={() => { setOpen(null); onPromote(r); }}>
                        <CalendarPlus size={13} aria-hidden="true" />给它一段时间
                      </button>
                    )}
                    {canEdit && <button
                      className="btn btn--sm btn--quiet" type="button"
                      onClick={async () => {
                        const sh = await runAction(() => shiftSlotToDate(r.slot.id, addDays(date, 1)));
                        setOpen(null);
                        if (sh) await undoable('已顺延到' + dayWord(addDays(date, 1), todayLedger()), sh.revert);
                        else toast('这条排期无法顺延，请查看目标日的计划。');
                      }}
                    >
                      顺延到{dayWord(addDays(date, 1), todayLedger())}
                    </button>}
                    {canEdit && <button
                      className="btn btn--sm btn--danger" type="button"
                      onClick={async () => {
                        const del = await runAction(() => purgeSlot(r.slot.id));
                        setOpen(null);
                        if (del) await undoable('已删掉这条计划', del.revert);
                        else toast('这条计划已结账或已删除');
                      }}
                    >
                      <Trash2 size={13} aria-hidden="true" />删掉
                    </button>}
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}

/** 空态下今日页自己给文案，这里不再摆一个入口（避免同一页两个「排一件」） */
