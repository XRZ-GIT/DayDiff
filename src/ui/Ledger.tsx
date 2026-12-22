/**
 * 今日页的「账本」视图（用户 11-24 反馈：比例轴把计划/实录/底图叠在同一格上，互相压、块一多就收进 ＋N）。
 * 流水账一行一件事，按时间排；空隙是行与行之间的插入位——几何上不可能重叠，也就不需要列分配。
 * 顶部色带只回答「今天这 24 小时被什么占着」，不参与点击（点它没有下一步动作，见 design §1 P3）。
 */
import { Check, Plus, X } from 'lucide-react';
import type { DayBlock, DayView } from '../db/day';
import { formatDuration, toHM } from '../core/date';
import { blockClass, blockMeta, bucketClass, planStatusLabel, StateMark } from './TimeAxis';
import { PriorityMark } from './PlanPriority';
import { isPlanDone } from '../core/plan';

const MIN_GAP = 15;

type Row = { key: string; block: DayBlock } | { key: string; gap: { start: number; end: number } };

/**
 * 行序按开始时间，游标只前进：两块重叠时第二块不会盖到第一块上面，
 * 而是紧跟其后——重叠本身另有标记（同一时段超过一件就在行首写「并 N」）。
 */
function rowsOf(view: DayView): Row[] {
  const blocks = [...view.blocks].sort((a, b) => a.start - b.start || a.end - b.end);
  const rows: Row[] = [];
  let cursor = view.axis.from_min;
  for (const b of blocks) {
    if (b.start - cursor >= MIN_GAP) rows.push({ key: 'g' + cursor, gap: { start: cursor, end: b.start } });
    rows.push({ key: b.id, block: b });
    cursor = Math.max(cursor, b.end);
  }
  if (view.axis.to_min - cursor >= MIN_GAP) rows.push({ key: 'g' + cursor, gap: { start: cursor, end: view.axis.to_min } });
  return rows;
}

/** 同一时刻并排几件：流水账不怕重叠，但要把「这时段我排了两件事」说出来 */
function stackCnt(blocks: DayBlock[]): Map<string, number> {
  const at = new Map<number, number>();
  for (const b of blocks) at.set(b.start, (at.get(b.start) ?? 0) + 1);
  const out = new Map<string, number>();
  for (const b of blocks) out.set(b.id, at.get(b.start) ?? 1);
  return out;
}

export interface LedgerProps {
  view: DayView;
  onGap: (start: number, end: number) => void;
  onBlock: (b: DayBlock) => void;
}

export function Ledger({ view, onGap, onBlock }: LedgerProps) {
  const rows = rowsOf(view);
  const stacked = stackCnt(view.blocks);
  const now = view.now_min;

  if (!view.blocks.length && !view.timeless.length) {
    return (
      <div className="ledger ledger--empty">
        {view.editable && !view.settled && !view.list_rows.length && <button type="button" className="ledger__new" onClick={() => onGap(view.axis.from_min, view.axis.to_min)}>
          <Plus size={15} aria-hidden="true" />给{view.label}排第一件事
        </button>}
        <p className="meta">
          {view.is_future
            ? '点空隙排一件事；这天过完才对账。'
            : '这天没有安排具体时段。'}
        </p>
      </div>
    );
  }

  return (
    <ol className="ledger">
      {rows.map(r => ('gap' in r ? (
        <li key={r.key}>
          {view.editable && !view.settled && <button
            type="button"
            className="ledger__gap"
            onClick={() => onGap(r.gap.start, r.gap.end)}
            aria-label={'空 ' + formatDuration(r.gap.end - r.gap.start) + '，' + toHM(r.gap.start) + ' 到 ' + toHM(r.gap.end) + '，排一件事'}
          >
            <span className="num ledger__time">{toHM(r.gap.start)}</span>
            <span className="ledger__main">
              <span className="meta">空 {formatDuration(r.gap.end - r.gap.start)}</span>
            </span>
            <Plus size={14} aria-hidden="true" className="ledger__plus" />
          </button>}
        </li>
      ) : (
        <li key={r.key} className={'ledger__li ' + blockClass(r.block)}>
          <button
            type="button"
            className={'ledger__row' + (now != null && now >= r.block.start && now < r.block.end ? ' is-now' : '')}
            data-slot={r.block.slot?.id ?? ''}
            onClick={() => onBlock(r.block)}
          >
            <span className="num ledger__time">{toHM(r.block.start)}<i>–</i>{toHM(r.block.end)}</span>
            <span className="ledger__main">
              <span className="ledger__title">{r.block.title}</span>
              <span className="meta">{blockMeta(r.block)}</span>
              <PriorityMark priority={r.block.slot?.priority} />
            </span>
            {(stacked.get(r.block.id) ?? 1) > 1 && <span className="chip chip-sm" title="同一时段还排了别的事">并 {(stacked.get(r.block.id) ?? 1)}</span>}
            {r.block.item && r.block.kind === 'plan' && !r.block.pendingRoutine && (
              <span className={'chip chip-sm ' + (isPlanDone(r.block.item.bucket) ? 'plan-status--done' : bucketClass(r.block.item.bucket))}>
                <StateMark bucket={isPlanDone(r.block.item.bucket) ? 'done' : r.block.item.bucket} />{planStatusLabel(r.block.item.bucket)}
              </span>
            )}
          </button>
        </li>
      )))}
      {/* 只记了时长、没写时段的实录：轴上画不出来，但必须在这里看得见——看得见才删得掉 */}
      {view.timeless.map(b => (
        <li key={'x' + b.id} className="ledger__li block--actual">
          <button type="button" className="ledger__row" onClick={() => onBlock(b)}>
            <span className="num ledger__time">没写时段</span>
            <span className="ledger__main">
              <span className="ledger__title">{b.title}</span>
              <span className="meta">{formatDuration(b.minutes ?? 0)} · 点开查看实录</span>
            </span>
          </button>
        </li>
      ))}
    </ol>
  );
}

/** 色标（用户 11-25：「日常事情和普通事情颜色区分」）——三个色块加两个图标，比一句解释好读 */
const KEY: [string, string][] = [['block--baseline', '固定日程'], ['block--routine', '日常'], ['block--plan', '临时计划']];

function Legend() {
  return (
    <div className="legend">
      {KEY.map(([c, t]) => <span key={t} className="legend__i"><i className={'legend__sw ' + c} aria-hidden="true" />{t}</span>)}
      <span className="legend__i"><Check size={12} className="state-mark bucket--done" aria-hidden="true" />做了</span>
      <span className="legend__i"><X size={12} className="state-mark bucket--miss" aria-hidden="true" />没做</span>
    </div>
  );
}

/** 只读色带：整天的形状一眼看完，不参与交互（可点的东西一律在行上） */
export function Ribbon({ view }: { view: DayView }) {
  const pct = (m: number) => (m / 1440) * 100;
  return (
    <div className="ribbon">
      <div className="ribbon__track" role="img" aria-label={'一天 ' + view.blocks.length + ' 段：' + view.blocks.map(b => toHM(b.start) + ' ' + b.title).join('；')}>
        {view.blocks.map(b => (
          <i
            key={b.id}
            className={'ribbon__seg ' + blockClass(b) + (b.item ? ' ' + bucketClass(b.item.bucket) : '')}
            style={{ left: pct(Math.min(b.start, 1440)) + '%', width: Math.max(0.4, pct(Math.min(b.end, 1440) - b.start)) + '%' }}
          />
        ))}
        {view.now_min != null && <span className="ribbon__now" style={{ left: pct(Math.min(view.now_min, 1440)) + '%' }} />}
      </div>
      <div className="ribbon__scale num meta" aria-hidden="true"><span>0</span><span>6</span><span>12</span><span>18</span><span>24</span></div>
      <Legend />
    </div>
  );
}

export type TodayMode = 'ledger' | 'axis' | 'compare';

export function ViewSwitch({ mode, onChange }: { mode: TodayMode; onChange: (m: TodayMode) => void }) {
  return (
    <div className="seg" role="group" aria-label="今日视图">
      <button type="button" className="seg__btn" aria-pressed={mode === 'ledger'} onClick={() => onChange('ledger')}>流水账</button>
      <button type="button" className="seg__btn" aria-pressed={mode === 'axis'} onClick={() => onChange('axis')}>时间轴</button>
      <button type="button" className="seg__btn" aria-pressed={mode === 'compare'} onClick={() => onChange('compare')}>对照</button>
    </div>
  );
}
