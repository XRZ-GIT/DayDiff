/**
 * 类目分布条（design §5 AspectBar）。
 * 这层原来还挂着「说清度环＋缺项清单」，11-24 随录入门槛一起拆了：分数只在幕后排序，不再上屏。
 */
import { pctLabel } from '../core/report';

export interface AspectRow { label: string; plan: number; done: number; adherence: number | null; n: number }

/** 横向条：条长按计划分钟归一，右边写数（design §4.2 三重编码：色＋形＋字） */
export function AspectBar({ rows, cap }: { rows: AspectRow[]; cap?: number }) {
  const list = (cap ? rows.slice(0, cap) : rows).filter(r => r.plan > 0);
  const max = Math.max(1, ...list.map(r => Math.max(r.plan, r.done)));
  if (!list.length) return <p className="meta">这段时间没有可切的类目数据。</p>;
  return (
    <div className="abar">
      {list.map(r => (
        <div className="abar__row" key={r.label}>
          <span className="abar__label grow">{r.label}</span>
          <span className="abar__bar">
            <i className="abar__seg abar__seg--plan" style={{ width: (r.plan / max) * 100 + '%' }} />
            <i className="abar__seg abar__seg--done" style={{ width: (r.done / max) * 100 + '%' }} />
          </span>
          <span className="abar__num num">{r.done}/{r.plan} 件</span>
          <span className="abar__num num">{pctLabel(r.adherence)}</span>
        </div>
      ))}
      <p className="meta">空心＝排了几件，实心＝做成几件。</p>
    </div>
  );
}
