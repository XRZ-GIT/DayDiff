/**
 * 今日页的「欠着要办的」一列（用户 11-26：缺少没做完事的处理方式、这两天要完成的事该怎么办）。
 * 只做两件事：把该处理的东西按紧迫度摊开，每件给一个主按钮＋两三个别的去处；
 * 计数与措辞的判据在 core/loops，取数在 db/diff:openLoops，这里不掺判据。
 */
import { useState } from 'react';
import { Hourglass, MoreHorizontal } from 'lucide-react';
import type { LoopItem } from '../core/loops';
import { dayWord } from '../core/date';
import { loopNote, loopPrimary, loopsSummary, loopsTop } from '../core/loops';
import { dropTask, shiftManyToDate } from '../db/day';
import { shiftPlan } from './actions';
import { Section } from './bits';
import { runAction } from './live';
import { toast, undoable } from './toast';
import { rule } from './JudgeCard';
import { reviewActionLink } from './route';
import { MissMark } from './PlanPriority';

export interface OpenLoopsProps {
  rows: LoopItem[];
  book: string;
  misses: ReadonlyMap<string, number>;
  scheduleDate: string;
  /** 「排进空隙」交给今日页：只有它手上有这一天的空隙几何 */
  onPlace: (it: LoopItem) => void;
  /** 「拆小再排」也交给今日页：拆完第一段要落到空隙里 */
  onSplit: (it: LoopItem) => void;
}

const WHY_ICON = { overdue: '!', due: '·', missed: '×', partial: '◐', unsettled: '?', never: '·' } as const;

export function OpenLoops({ rows, book, misses, scheduleDate, onPlace, onSplit }: OpenLoopsProps) {
  const [open, setOpen] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [moving, setMoving] = useState<string | 'all' | null>(null);
  if (!rows.length) return null;
  const word = dayWord(scheduleDate, book);
  const due = (item: LoopItem) => item.status === 'overdue' || item.status === 'due';
  const missed = (item: LoopItem) => misses.get(item.task_id ?? '') ?? 0;
  const ordered = [...rows].sort((a, b) => Number(due(b)) - Number(due(a)) || (due(a) ? 0 : missed(b) - missed(a)));
  const shown = showAll ? ordered : loopsTop(ordered, 4);
  const movable = rows.filter(r => r.slot_id && r.status !== 'unsettled');

  const move = async (it: LoopItem) => {
    if (moving || !it.slot_id) return;
    setMoving(it.key);
    try { if (await shiftPlan(it.slot_id, scheduleDate, it.title)) setOpen(null); }
    finally { setMoving(null); }
  };

  const markDone = async (it: LoopItem, button: HTMLElement) => {
    if (!it.slot_id || !it.date) return;
    if (await rule({ plan_slot_id: it.slot_id, task_id: it.task_id, title: it.title }, it.date, 'done', button)) setOpen(null);
  };

  const giveUp = async (it: LoopItem) => {
    const revert = await runAction(() => dropTask(it.task_id!));
    setOpen(null);
    await undoable('标成不做了：不再催，欠账榜里还能翻到', revert);
  };

  const moveAll = async () => {
    if (moving) return;
    setMoving('all');
    try {
      const r = await runAction(() => shiftManyToDate(movable.map(x => x.slot_id!), scheduleDate));
      if (!r) { toast('没有可以顺延到' + word + '的事项'); return; }
      await undoable('已顺延 ' + r.moved + ' 件到' + word, r.revert);
    } catch {
      toast('顺延保存失败，请再试一次');
    } finally {
      setMoving(null);
    }
  };

  return (
    <Section title={'欠着要办的 ' + rows.length + ' 件'} icon={Hourglass} right={<span className="meta">{loopsSummary(rows, book)}</span>}>
      <ul className="list">
        {shown.map(it => (
          <li key={it.key} className="col gap0">
            <div className="row spread">
              <span className="grow">
                <span className="block--title task-title">{it.title}</span>
                <span className="meta">　{loopNote(it, book)}{it.shift_count >= 2 ? ' · 顺延 ' + it.shift_count + ' 次' : ''}</span>
                <MissMark count={misses.get(it.task_id ?? '') ?? 0} />
              </span>
              <span className="chip chip-sm" aria-hidden="true">{WHY_ICON[it.status]}</span>
              <button
                className="btn btn--sm" type="button" disabled={!!moving}
                onClick={() => (loopPrimary(it) === 'shift' ? void move(it) : onPlace(it))}
              >
                {moving === it.key ? '顺延中…' : loopPrimary(it) === 'shift' ? '挪到' + word : '排进空隙'}
              </button>
              <button className="iconbtn" type="button" aria-label="别的去处" onClick={() => setOpen(open === it.key ? null : it.key)}>
                <MoreHorizontal size={15} />
              </button>
            </div>
            {open === it.key && (
              <div className="row wrap gap8">
                {it.slot_id && it.date && <>
                  <button className="btn btn--sm btn--quiet" type="button" onClick={event => void markDone(it, event.currentTarget)}>其实做了</button>
                  <a className="btn btn--sm btn--quiet" href={reviewActionLink('ask.unknown', it.date, it.slot_id) ?? undefined}>去对账</a>
                </>}
                {it.task_id && <button className="btn btn--sm btn--quiet" type="button" onClick={() => { setOpen(null); onSplit(it); }}>拆小再排</button>}
                {it.task_id && <button className="btn btn--sm btn--danger" type="button" onClick={() => void giveUp(it)}>不做了</button>}
              </div>
            )}
          </li>
        ))}
      </ul>
      <div className="row wrap gap8">
        {movable.length > 1 && <button className="btn btn--sm" type="button" disabled={!!moving} onClick={() => void moveAll()}>
          {moving === 'all' ? '顺延中…' : '把没做成的 ' + movable.length + ' 件都挪到' + word}</button>}
        {rows.length > shown.length && (
          <button className="btn btn--sm btn--quiet" type="button" onClick={() => setShowAll(true)}>还有 {rows.length - shown.length} 件</button>
        )}
      </div>
    </Section>
  );
}
