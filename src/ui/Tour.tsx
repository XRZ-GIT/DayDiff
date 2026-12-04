/**
 * 首屏三步示例（11-24 用户：「进去根本不会用……首屏给一个可点的 3 步示例，用真实交互，不是图片」）。
 * 三步就是产品的三步：排一句 → 记一笔 → 结个账。每一步按下去走的都是真入口，
 * 做出来的数据也就是真数据，所以「第几步做完了」不需要另存状态——从当天的账上直接读出来。
 */
import type { DayView } from '../db/day';

const TOUR_KEY = 'daydiff.toured';

/** 按过「不用教」就永远不再出现（UI 口味，进 localStorage，不进备份） */
export function tourDismissed(): boolean {
  try { return localStorage.getItem(TOUR_KEY) === '1'; } catch { return false; }
}

export function markTourDismissed(): void {
  try { localStorage.setItem(TOUR_KEY, '1'); } catch { /* 隐私模式写不进去，本次会话仍然生效 */ }
}

export interface TourProps {
  view: DayView;
  onPlan: () => void;
  onQuick: () => void;
  onSettle: () => void;
  onDismiss: () => void;
  canReview: boolean;
}

export function Tour({ view, onPlan, onQuick, onSettle, onDismiss, canReview }: TourProps) {
  const planned = view.blocks.some(b => b.kind === 'plan') || view.list_rows.length > 0;
  const hasActual = view.metrics.actual_min > 0 || view.metrics.item_done_cnt > 0;
  const next = !planned
    ? { hint: '写下一件今天想做的事，有时间也可以一起写。', label: '排一件事', run: onPlan }
    : !hasActual
      ? { hint: '事情做完以后，可以点「做了」，也可以补记花了多久。', label: '记一笔', run: onQuick }
      : canReview ? { hint: '一天结束时，核对计划和实际，再结账。', label: '去结账', run: onSettle }
        : { hint: '晚上 6 点后可核对今天的计划和实录。', label: '记一笔', run: onQuick };

  return (
    <div className="card tour">
      <p className="meta">{next.hint}</p>
      <div className="row wrap gap8">
        <button className="btn btn--primary" type="button" onClick={next.run}>{next.label}</button>
        {!planned && <button className="btn btn--quiet" type="button" onClick={onQuick}>先记一笔</button>}
        <button className="btn btn--quiet" type="button" onClick={onDismiss}>跳过引导</button>
      </div>
    </div>
  );
}
