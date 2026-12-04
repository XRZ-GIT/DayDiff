/**
 * 手绘图（design §4.2 三重编码：色 ＋ 形状/纹理 ＋ 文字；0 新依赖，SVG/CSS 手画）。
 * 11-24 B 档重做（用户：「数据表和图太简单不直观，基本的条形图和值都没对齐，一二三四五六日这些字又那么大」）：
 * 柱与标签一律走 HTML 网格，不再画进 SVG viewBox——SVG 里的 font-size 是「用户单位」，会随 viewBox 缩放，
 * 七天那一排「一二三四五六日」在手机上被放大到 30px 以上，而数字那行是普通 13px，两者永远对不齐。
 * 图只替代扫读，不替代读数：每个图都留一行数字，缺数据就整块不画而不是画一根空条。
 */
import type { BucketSeg, DayCount, HourCell } from '../core/charts';
import { formatDuration } from '../core/date';
import { bucketClass, bucketLabel } from './TimeAxis';

/** 堆叠条：一眼看这天/这周的时间被分成哪几块。段宽 <12% 不写字，名字落到下面的图例里 */
export function BucketBar({ segs, caption }: { segs: BucketSeg[]; caption?: string }) {
  if (!segs.length) return null;
  return (
    <div className="cbar">
      <div className="cbar__track" role="img" aria-label={caption ?? '这天的时间去向：' + segs.map(s => s.label + ' ' + formatDuration(s.min)).join('，')}>
        {segs.map(s => (
          <i key={s.bucket} className={'cbar__seg ' + bucketClass(String(s.bucket))} style={{ inlineSize: s.pct + '%' }} title={s.label + ' ' + formatDuration(s.min)}>
            {s.pct >= 12 && <span className="cbar__num num">{Math.round(s.pct)}%</span>}
          </i>
        ))}
      </div>
      <ul className="cbar__legend">
        {segs.map(s => (
          <li key={s.bucket} className="row gap8">
            <i className={'cbar__swatch ' + bucketClass(String(s.bucket))} aria-hidden="true" />
            <span className="grow">{bucketLabel(String(s.bucket))}</span>
            <span className="num">{formatDuration(s.min)}</span>
            <span className="meta num">{Math.round(s.pct)}%</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

const WD = ['一', '二', '三', '四', '五', '六', '日'];

/**
 * 一周构成环（报告页头部，参考运动健康类 app 那种「一个大数 ＋ 一圈构成」）：
 * 每段一个判定桶，pathLength=100 把周长归一，段宽就是百分比本身，改数据不用重算半径。
 * 中心那个数是 HTML 叠在 SVG 上的，不是 SVG 文本——否则又会被 viewBox 放大。
 */
export function ScoreRing({ segs, rate }: { segs: { bucket: string; label: string; pct: number }[]; rate: number | null }) {
  let acc = 0;
  const shown = rate == null ? null : Math.min(100, Math.round(rate * 100));
  const over = rate != null && rate > 1;
  return (
    <div className="ring ring--lg">
      <svg viewBox="0 0 100 100" className="ring__svg" role="img"
        aria-label={(shown == null ? '完成度暂不显示' : '按计划做完 ' + shown + (over ? '% 以上' : '%'))
          + (segs.length ? '。组成：' + segs.map(s => s.label + ' ' + Math.round(s.pct) + '%').join('、') : '')}>
        <circle cx="50" cy="50" r="42" pathLength={100} className="ring__base" />
        <g transform="rotate(-90 50 50)" className="ring__arcs">
          {segs.map(s => {
            const w = Math.max(0, s.pct - 1.5);
            const off = -acc;
            acc += s.pct;
            return (
              <circle key={s.bucket} cx="50" cy="50" r="42" pathLength={100}
                className={'ring__seg ' + bucketClass(String(s.bucket))}
                strokeDasharray={w + ' ' + (100 - w)} strokeDashoffset={off} />
            );
          })}
        </g>
      </svg>
      <span className="ring__lab" aria-hidden="true">
        <b className="ring__num num">{shown == null ? '—' : shown}</b>
        {shown != null && <i className="ring__unit">{over ? '%+' : '%'}</i>}
      </span>
    </div>
  );
}

/**
 * 计划 vs 实际：每天一列，三行共用同一个列宽（周标签 / 柱 / 数字），所以柱和值天然同列对齐。
 * 计划是空心框、做成是实底——色盲与黑白打印下也分得开（design §4.2）。
 */
export function PlanActualChart({ pairs, max, onSelect }: { pairs: DayCount[]; max: number; onSelect?: (from: string, to: string) => void }) {
  if (!pairs.length) return null;
  const cols = { gridTemplateColumns: `repeat(${pairs.length}, minmax(var(--tap), 1fr))` } as const;
  const scale = Math.max(1, max);
  return (
    <div className="pact">
      <div className="pact__scroller">
        <div className="pact__row" style={cols}>
          {pairs.map(p => {
            const label = p.label + '，' + (p.settled === 0 ? '未结账' : '排了 ' + p.plan + ' 件，做成 ' + p.done + ' 件');
            const content = <>
              <span className="pact__day" aria-hidden="true">
                {p.settled === 0 ? <i className="pact__open" /> : <>
                  {!!p.plan && <i className="pact__plan" style={{ blockSize: Math.round(p.plan / scale * 100) + '%' }} />}
                  {!!p.done && <i className="pact__done" style={{ blockSize: Math.round(p.done / scale * 100) + '%' }} />}
                </>}
              </span>
              <span className="pact__wd" aria-hidden="true">{p.wd == null ? p.label : WD[p.wd - 1]}</span>
              <span className="pact__num num" aria-hidden="true">{p.settled === 0 ? '·' : p.done}</span>
            </>;
            return p.from && onSelect
              ? <button key={p.from} type="button" className="pact__pick" aria-label={label}
                onClick={() => onSelect(p.from!, p.to ?? p.from!)}>{content}</button>
              : <span key={p.from ?? p.label} className="pact__pick" role="img" aria-label={label}>{content}</span>;
          })}
        </div>
      </div>
      <p className="meta">空心是计划，实心是做成，灰点是未结账。</p>
    </div>
  );
}

/**
 * 时段热力：这周每个钟点记了多少分钟。
 * 空白格是「没记」，不是「闲」——所以那句必须留着，否则图就在替用户编结论。
 */
export function HourHeat({ cells }: { cells: HourCell[] }) {
  const busiest = cells.reduce((a, b) => (b.min > a.min ? b : a), cells[0]);
  if (!cells.some(c => c.min > 0)) return null;
  return (
    <div className="heat">
      <div className="heat__grid" role="img" aria-label={`各小时记录量，最忙的是 ${busiest.hour} 点，约 ${formatDuration(busiest.min)}。`}>
        {cells.map(c => (
          <i key={c.hour} className={`heat__c heat__c--${c.level}`} title={c.hour + ':00 · ' + formatDuration(c.min)} />
        ))}
      </div>
      <div className="heat__axis num" aria-hidden="true">
        {[0, 3, 6, 9, 12, 15, 18, 21].map(h => <span key={h} style={{ inlineSize: `${(1 / 8) * 100}%` }}>{h}</span>)}
      </div>
      <p className="meta">深浅按最忙那格折算；<b>空白是"没记"，不是"没做"</b>。</p>
    </div>
  );
}
