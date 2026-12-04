/** 四态齐全（design §9）：空、忙、错、成功都要有东西可看，不许白屏。 */
import type { ReactNode } from 'react';
import { Inbox as InboxIcon, type LucideIcon } from 'lucide-react';

export function EmptyState({ title, hint, action, icon: Icon = InboxIcon }: { title: string; hint?: string; action?: ReactNode; icon?: LucideIcon }) {
  return (
    <div className="empty card">
      <Icon size={20} aria-hidden="true" />
      <p className="card-title empty__title">{title}</p>
      {hint && <p className="meta">{hint}</p>}
      {action && <div className="row wrap empty__act">{action}</div>}
    </div>
  );
}

/** 骨架行数与真实块数同阶，避免「先撑一屏再缩回去」的跳动 */
export function Skeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="col" aria-busy="true">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="skeleton" style={{ height: 'calc(var(--hour) * 0.6)' }} />
      ))}
    </div>
  );
}

export function Section({ title, icon: Icon, right, children, hidden }: { title: string; icon?: LucideIcon; right?: ReactNode; children: ReactNode; hidden?: boolean }) {
  // 手机 app 的做法：一级只看分组，具体操作进二级（设置页按 ?s= 分组，未命中的整块不渲染）
  if (hidden) return null;
  return (
    <section className="section">
      <div className="page__head">
        <h2 className="card-title">{Icon && <Icon size={15} aria-hidden="true" className="card-title__ico" />}{title}</h2>
        {right}
      </div>
      {children}
    </section>
  );
}

/** 分数环：具象度这种 0-100 的量用环比用进度条更省地方，颜色走 currentColor 由 class 决定 */
export function LoadError({ retry }: { retry: () => void }) {
  return <div className="card" role="alert">
    <h2 className="card-title">这次没读到账本</h2>
    <p className="meta">可以再试一次，或回到今日。</p>
    <div className="row wrap gap8">
      <button className="btn" type="button" onClick={retry}>重试</button>
      <a className="btn btn--quiet" href="#/today">回到今日</a>
    </div>
  </div>;
}

export function Ring({ value, label, tone }: { value: number | null; label?: string; tone?: string }) {
  const r = 15;
  const c = 2 * Math.PI * r;
  const pct = Math.max(0, Math.min(100, value ?? 0)) / 100;
  return (
    <span className={'ring' + (tone ? ' ' + tone : '')} title={label ?? String(value)}>
      <svg viewBox="0 0 34 34" width="34" height="34" aria-hidden="true">
        <circle cx="17" cy="17" r={r} className="ring__track" strokeWidth="3" fill="none" />
        <circle
          cx="17" cy="17" r={r} className="ring__val" strokeWidth="3" fill="none"
          strokeDasharray={`${(c * pct).toFixed(1)} ${c.toFixed(1)}`} transform="rotate(-90 17 17)" strokeLinecap="butt"
        />
      </svg>
      <span className="ring__num num">{value == null ? '—' : Math.round(value)}</span>
    </span>
  );
}
