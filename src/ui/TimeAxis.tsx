/**
 * 今日页的时间轴（design §5 TimeAxis、§4.4 几何）。
 * 三条硬规矩：
 * 1. 像素只从 --hour 派生（axisOffset/axisHeight），这里不出现任何数字乘像素；
 * 2. 底图/计划/实录三层同时画，历史日只读但**不降级**（design §1 P2）；
 * 3. 空隙是「可以排一件事的地方」，所以它是个按钮，不是一片装饰。
 */
import { ArrowRight, Check, Clock3, HelpCircle, Minus, X } from 'lucide-react';
import { axisHeight, axisOffset, type DayAxis } from '../core/axis';
import type { DayBlock, DayView } from '../db/day';
import { formatDuration, toHM } from '../core/date';
import { PriorityMark } from './PlanPriority';

const BUCKET_LABEL: Record<string, [string, string]> = {
  done: ['bucket--done', '已完成'],
  overrun: ['bucket--over', '超时'],
  early: ['bucket--early', '提前收工'],
  partial: ['bucket--partial', '没做完'],
  shifted: ['bucket--defer', '已顺延'],
  missed: ['bucket--miss', '没做'],
  unknown: ['bucket--unknown', '没判定'],
  unplanned: ['bucket--unplanned', '计划外'],
  excluded: ['bucket--unknown', '这次不算'],
  dropped: ['bucket--miss', '不做了'],
};

export const bucketLabel = (bucket?: string | null): string => (bucket ? BUCKET_LABEL[bucket]?.[1] ?? bucket : '');
export const bucketClass = (bucket?: string | null): string => (bucket ? BUCKET_LABEL[bucket]?.[0] ?? '' : '');

export const KIND_CLASS = { baseline: 'block--baseline', plan: 'block--plan', actual: 'block--actual', unplanned: 'block--unplanned' } as const;

/**
 * 三种「块」一眼分得开（用户 11-25：日常事情和普通事情颜色区分）：
 * 底图＝灰（结构性，不判做没做）、日常＝青（自己循环的事，从日常/模板生成）、临时事务＝蓝（一句话排进去的）。
 * 日常在 11-24 之后也算计划，所以 kind 分不出来，只能看它挂没挂 routine。
 */
export function blockClass(b: DayBlock): string {
  if (b.kind !== 'plan') return KIND_CLASS[b.kind];
  const s = b.slot;
  return s && (s.source === 'routine' || s.routine_id) ? 'block--routine' : KIND_CLASS.plan;
}

/**
 * 「完成事件和未完成事件颜色区分」（用户 11-25）：颜色是第二编码，形状是第一编码——
 * 薄块上写不下「已完成」三个字时，✓ / ✕ / ？ 仍然说得出这一格的结局（design §4.2 三重编码、WCAG 1.4.1）。
 */
const STATE_ICON = {
  done: Check, overrun: Clock3, early: Clock3, partial: Clock3, shifted: ArrowRight,
  missed: X, dropped: Minus, unknown: HelpCircle, excluded: Minus,
} as const;

export function StateMark({ bucket, small }: { bucket?: string | null; small?: boolean }) {
  const Icon = STATE_ICON[(bucket ?? 'unknown') as keyof typeof STATE_ICON] ?? HelpCircle;
  return <Icon size={small ? 12 : 13} aria-hidden="true" className={'state-mark ' + bucketClass(bucket)} />;
}

function tickMarks(axis: DayAxis): { min: number; label: string }[] {
  const out: { min: number; label: string }[] = [];
  for (let m = Math.ceil(axis.from_min / 60) * 60; m <= axis.to_min; m += 60) out.push({ min: m, label: toHM(m) });
  return out;
}

/** 同一时段挤不下（超过列数上限）的块，收进「＋N」而不是压在第 0 列上假装看不见 */
function overflowGroups(blocks: DayBlock[]): { min: number; list: DayBlock[] }[] {
  const map = new Map<number, DayBlock[]>();
  for (const b of blocks) {
    if (!b.overflow) continue;
    const key = Math.floor(b.start / 30) * 30;
    map.set(key, [...(map.get(key) ?? []), b]);
  }
  return [...map.entries()].sort((a, b) => a[0] - b[0]).map(([min, list]) => ({ min, list }));
}

/** 一条格子的第二行话：先说打算投多少，再说实际记到多少，底图永远标「固定」 */
export function blockMeta(b: DayBlock): string {
  const real = (b.logs ?? []).reduce((s, l) => s + (l.minutes ?? 0), 0)
    || (b.log ? b.log.minutes ?? 0 : 0);
  if (b.kind === 'baseline') {
    return formatDuration(b.end - b.start) + ' 固定' + (real ? ' · 实录 ' + formatDuration(real) : '');
  }
  if (b.kind === 'plan') {
    const est = b.slot?.minutes ?? b.planned_min ?? 0;
    const got = b.item?.actual_min ?? real;
    return '计划 ' + formatDuration(est) + (got ? ' · 实际 ' + formatDuration(got) : ' · ' + (b.pendingRoutine ?? '还没记'));
  }
  return '实录 ' + formatDuration(b.minutes ?? b.end - b.start);
}

export interface TimeAxisProps {
  view: DayView;
  onGap: (start: number, end: number) => void;
  onBlock: (b: DayBlock) => void;
  onMore: (min: number, list: DayBlock[]) => void;
}

export function TimeAxis({ view, onGap, onBlock, onMore }: TimeAxisProps) {
  const { axis } = view;
  const drawn = view.blocks.filter(b => !b.overflow);
  const more = overflowGroups(view.blocks);
  const timerOn = view.timer?.slot_id;
  const nowTop = view.now_min != null && view.now_min >= axis.from_min && view.now_min <= axis.to_min
    ? axisOffset(Math.min(view.now_min, axis.to_min), axis.from_min) : null;

  return (
    <div className="ledger axis" style={{ height: axisHeight(axis.to_min - axis.from_min) }} data-editable={view.editable}>
      <div className="axis__ticks" aria-hidden="true">
        {tickMarks(axis).map((t, i, a) => (
          <span key={t.min} className={'axis__tick num' + (i === 0 ? ' axis__tick--first' : i === a.length - 1 ? ' axis__tick--last' : '')}
            style={{ top: axisOffset(t.min, axis.from_min) }}>
            {t.label}
          </span>
        ))}
      </div>

      <div className="axis__lane">
        {view.editable && !view.settled && axis.draw_gaps.map(g => (
          <button
            key={'g' + g.start}
            type="button"
            className="gap-block axis__gap"
            style={{ top: axisOffset(g.start, axis.from_min), height: axisHeight(g.min) }}
            onClick={() => onGap(g.start, g.end)}
            title="把一件事排进这段空隙"
            aria-label={'空隙 ' + formatDuration(g.min) + '，' + toHM(g.start) + ' 到 ' + toHM(g.end) + '，排一件事'}
          >
            <span className="meta">空隙 {formatDuration(g.min)}</span>
            <span className="axis__gap-plus" aria-hidden="true">＋</span>
          </button>
        ))}

        {drawn.map(b => {
          const span = Math.max(Math.min(b.end, axis.to_min) - b.start, 1);
          // 高度只有一行字的块硬印第二行会被 overflow 裁成半截：按高度决定说几句（薄块宁可只留标题）
          const thin = span < 55, tight = span < 60;
          return (
            <button
              key={b.id}
              type="button"
              className={'block ' + blockClass(b) + (thin ? ' block--thin' : '') + (b.id === timerOn || b.slot?.id === timerOn ? ' block--timing' : '')}
              style={{
                top: axisOffset(b.start, axis.from_min),
                height: axisHeight(thin ? Math.max(span, 30) : span),
                left: `calc(${(b.col / b.cols) * 100}% + 1px)`,
                width: `calc(${100 / b.cols}% - 2px)`,
              }}
              onClick={() => onBlock(b)}
              data-kind={b.kind}
              data-slot={b.slot?.id ?? ''}
              data-priority={b.slot?.priority}
              aria-label={b.title + '，' + toHM(b.start) + ' 到 ' + toHM(b.end) + '，' + blockMeta(b)}
              title={b.title}
            >
              <span className="block--title">{b.title}</span>
              {!thin && <span className="meta dur block__meta">{blockMeta(b)} <PriorityMark priority={b.slot?.priority} /></span>}
              {b.item && b.kind === 'plan' && !b.pendingRoutine && (
                <span className={'chip chip-sm block__badge ' + bucketClass(b.item.bucket)}>
                  <StateMark bucket={b.item.bucket} small={tight} />
                  {!tight && bucketLabel(b.item.bucket)}
                </span>
              )}
            </button>
          );
        })}

        {more.map(g => (
          <button
            key={'m' + g.min}
            type="button"
            className="axis__more chip pop"
            style={{ top: axisOffset(g.min, axis.from_min) }}
            onClick={() => onMore(g.min, g.list)}
          >
            ＋{g.list.length}
          </button>
        ))}

        {nowTop && (
          <div className="axis__now" style={{ top: nowTop }} aria-hidden="true">
            <span className="axis__now-dot" />
            <span className="axis__now-label num">{toHM(view.now_min!)}</span>
          </div>
        )}
      </div>
    </div>
  );
}
