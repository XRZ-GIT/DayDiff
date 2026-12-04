/**
 * 就地追问卡（design §1 P3：≤3 行；§3.4：三个按钮就是全部）。
 * 「这次不算」改分母而不是跳过——它进 excluded，不进任何一桶（analytics §3.0.1）。
 * 未结账的那天还能就地改这条**写的是什么**：名字记错了不该只能忍到明天。
 */
import { useState, type ReactNode } from 'react';
import type { Bucket, DiffItem } from '../types';
import { isPlanDone } from '../core/plan';
import { clearRuling, ruleOutcome } from '../db/diff';
import { get, put } from '../db/db';
import { editLog, nameSlot } from '../db/day';
import { renameTask } from '../db/task';
import { runAction } from './live';
import { toast, undoable } from './toast';
import { Check, Hourglass, Minus, PenLine, X } from 'lucide-react';

export interface JudgeCardProps {
  item: DiffItem;
  date: string;
  /** 底部那条「为什么判不了」的原文，最多两行，超了就省略 */
  compact?: boolean;
  /** 这天结过账就不给改描述了：结账的含义是这天的数定下来了 */
  settled?: boolean;
}

const RULED: Record<string, string> = {
  done: '记为做了', done_inferred: '记为做了', partial: '已记为没做完', missed: '记为没做',
  excluded: '这次不算（分母已减）', dropped: '这事不做了', unknown: '先不判',
};

export type ManualResult = 'done' | 'partial' | 'missed' | 'excluded';

export async function rule(item: Pick<DiffItem, 'plan_slot_id' | 'task_id'>, date: string, state: ManualResult | 'unknown'): Promise<void> {
  const slotId = item.plan_slot_id;
  if (!slotId) return;
  const before = await get('outcome', slotId);
  await runAction(async () => {
    if (state === 'unknown') await clearRuling(slotId);
    else await ruleOutcome({ plan_slot_id: slotId, task_id: item.task_id, date, state });
  });
  toast(state === 'unknown' ? '撤回了这次判定' : RULED[state], state === 'unknown' ? undefined : {
    label: '撤销',
    run: () => runAction(() => before ? put('outcome', before) : clearRuling(slotId)),
  });
}

/**
 * 「这条写的是什么」有三个落点，按谁能承载这段文字排：
 * 绑了事务就改事务名（同一件事在别的日子里也叫这个），只有实录就改那句备注，
 * 两者都没有的格子起个名字（新建事务再绑上，撤销连新建的一起收）。
 */
export async function editDesc(t: { task_id?: string | null; log_id?: string | null; slot_id?: string | null }, text: string): Promise<boolean> {
  const next = text.trim();
  if (!next) return false;
  if (t.task_id) {
    const r = await runAction(() => renameTask(t.task_id!, next));
    if (!r) return false;
    await undoable('已改成「' + next + '」', r.revert);
    return true;
  }
  if (t.log_id) {
    const revert = await runAction(() => editLog(t.log_id!, { note: next }));
    if (!revert) return false;
    await undoable('已改成「' + next + '」', revert);
    return true;
  }
  if (t.slot_id) {
    const r = await runAction(() => nameSlot(t.slot_id!, next));
    if (!r) return false;
    await undoable('已给这格写上「' + next + '」', r.revert);
    return true;
  }
  return false;
}

/** 判定卡上的那条计划：先看事务，再看它收的实录，最后才是格子本身 */
export const descOfItem = (item: DiffItem) => ({
  task_id: item.task_id, log_id: item.log_ids[0] ?? null, slot_id: item.plan_slot_id,
});

export function DescEdit({ value, onSave }: { value: string; onSave: (t: string) => Promise<boolean> }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState(value);
  if (!open) {
    return (
      <button className="btn btn--sm btn--quiet" type="button" onClick={() => { setText(value); setOpen(true); }}>
        <PenLine size={13} aria-hidden="true" /> 改描述
      </button>
    );
  }
  const save = async () => {
    if (await onSave(text)) setOpen(false);
  };
  return (
    <div className="row wrap gap8">
      <input
        className="input grow" value={text} autoFocus aria-label="这件事写的是什么"
        onChange={e => setText(e.target.value)}
        onKeyDown={e => { if (e.key === 'Enter') void save(); }}
      />
      <button className="btn btn--sm btn--primary" type="button" disabled={!text.trim()} onClick={() => void save()}>存</button>
      <button className="btn btn--sm btn--quiet" type="button" onClick={() => setOpen(false)}>算了</button>
    </div>
  );
}

export function JudgeActions({ bucket, disabled, onRule, children }: {
  bucket?: Bucket;
  disabled?: boolean;
  onRule: (state: ManualResult) => void;
  children?: ReactNode;
}) {
  return <>
      <div className="judge__acts row wrap">
        <button className="btn btn--sm judge__done" type="button" disabled={disabled} aria-pressed={isPlanDone(bucket)} onClick={() => onRule('done')}>
          <Check size={14} aria-hidden="true" />做了
        </button>
        <button className="btn btn--sm judge__partial" type="button" disabled={disabled} aria-pressed={bucket === 'partial'} onClick={() => onRule('partial')}>
          <Hourglass size={14} aria-hidden="true" />没做完
        </button>
        <button className="btn btn--sm judge__missed" type="button" disabled={disabled} aria-pressed={bucket === 'missed'} onClick={() => onRule('missed')}><X size={14} aria-hidden="true" />没做</button>
      </div>
      <div className="judge__acts row wrap">
        <button className="btn btn--sm btn--quiet" type="button" disabled={disabled} aria-pressed={bucket === 'excluded'} onClick={() => onRule('excluded')} title="这件事不参与完成度统计">
          <Minus size={14} aria-hidden="true" />这次不算
        </button>
        {children}
      </div>
  </>;
}

export function JudgeCard({ item, date, compact, settled }: JudgeCardProps) {
  return (
    <div className="judge card">
      <div className="judge__row">
        <strong className="task-title">{item.title}</strong>
        <span className="judge__time meta num">{item.actual_min > 0 && '实录 ' + item.actual_min + 'm · '}{item.planned_min ? '计划 ' + item.planned_min + 'm' : '没写时长'}</span>
      </div>
      <p className={'meta judge__why' + (compact ? ' clamp2' : '')}>{item.reason || '这条计划没有能对上号的记录。'}</p>
      {item.shifted_to && item.bucket !== 'shifted' && <p className="meta">已顺延到 {item.shifted_to}</p>}
      <JudgeActions bucket={compact ? undefined : item.bucket} onRule={state => void rule(item, date, state)}>
        {!settled && <DescEdit value={item.title} onSave={t => editDesc(descOfItem(item), t)} />}
      </JudgeActions>
    </div>
  );
}
