/**
 * 一条结论（design §5 InsightCard + §1 P3）：一句话 + 一句依据 + 一个承接动作 + 一句「别再提」。
 * 动作按钮的文案来自 detect.ts 的白名单，页面必须把它接到真函数上（闸门 4）。
 */
import type { ReactNode } from 'react';
import { ACTIONS } from '../core/detect';
import { BellOff } from 'lucide-react';

export interface InsightLike {
  rule_id: string;
  headline: string;
  action_id: string;
  severity: 'info' | 'good' | 'warn';
  why?: string;
}

export interface InsightCardProps {
  row: InsightLike;
  onAction: (actionId: string) => void;
  onSilence?: (ruleId: string) => void;
  /** 承接动作在页面上还没接上时传 null：宁可少一个按钮，也不给点不动的按钮 */
  actionFor?: (actionId: string) => ReactNode | null;
}

export function InsightCard({ row, onAction, onSilence, actionFor }: InsightCardProps) {
  const label = ACTIONS[row.action_id];
  const custom = actionFor?.(row.action_id);
  return (
    <div className={'insight card insight--' + row.severity}>
      <p className="insight__line">{row.headline}</p>
      {row.why && <p className="meta insight__why">{row.why}</p>}
      <div className="row wrap insight__act">
        {label && custom !== null && (
          <button className="btn" type="button" onClick={() => onAction(row.action_id)}>
            {custom ?? label}
          </button>
        )}
        {onSilence && row.severity !== 'good' && (
          <button className="btn chip" type="button" onClick={() => onSilence(row.rule_id)}>
            <BellOff size={13} aria-hidden="true" />这类先别再提
          </button>
        )}
      </div>
    </div>
  );
}
