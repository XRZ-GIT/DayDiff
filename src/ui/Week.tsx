import {useState} from 'react';
import {formatDuration} from '../core/date';
import {applyMoves,balanceDay,previewMoves,weekPlan} from '../db/week';
import {invalidate,useLive} from './live';
import {toast,undoable} from './toast';

export default function Week({start}:{start:string}) {
  const {data:days,ready,error} = useLive(()=>weekPlan(start),[start],[]);
  const [from,setFrom] = useState(0);
  const [dest,setDest] = useState(-1);
  const [choices,setChoices]=useState<Record<string,string>>({});
  const [expanded,setExpanded]=useState(false);
  const [accepted,setAccepted]=useState('');
  const [busy,setBusy] = useState(false);
  if (!ready || error) return <p className="meta">{error ? '暂时无法读取安排' : '正在查看未来七天…'}</p>;
  const day=days[from];
  const options=days.filter((d,i)=>i>from && !d.settled);
  const defaultDate=options.find(o=>o===days[dest])?.date ?? options[0]?.date;
  const suggested=balanceDay(days,from);
  const moves=day.movable.flatMap(r=>choices[r.slot.id] ? [{slot:r.slot,date:choices[r.slot.id]}] : []);
  const combinedDate=moves.some(m=>m.date!==moves[0]?.date) ? '' : moves[0]?.date ?? defaultDate;
  const {changes,errors}=previewMoves(days,moves);
  const exceeded=day.minutes-day.capacity;
  const overload=changes.some(d=>d.after>d.capacity && d.after>d.minutes);
  const previewKey=JSON.stringify([moves.map(m=>[m.slot.id,m.date]),changes.map(d=>[d.date,d.after,d.capacity])]);
  const [recommended]=previewMoves(days,suggested).changes;
  function choose(id:string,date:string) {
    setAccepted('');
    setChoices(prev=>({...prev,[id]:date}));
  }
  const optionsUI=options.map(d=><option key={d.date} value={d.date}>{d.date.slice(5)} · 余 {formatDuration(Math.max(0,d.capacity-d.minutes))}</option>);
  return <div className="card stack week-plan">
    <div className="row spread"><strong>未来七天</strong><span className="meta">待做用时 / 可用时间</span></div>
    {days.map((d,i)=><button key={d.date} className="queue-next" aria-pressed={from===i} onClick={()=>{setFrom(i);setDest(days.findIndex((t,j)=>j>i && !t.settled));setChoices({});setExpanded(false);}}>
      <strong>{from===i?'› ':''}{d.date.slice(5)}</strong>
      <span className={'grow '+(d.minutes>d.capacity?'warn-line':'')}>{formatDuration(d.minutes)} / {formatDuration(d.capacity)}</span>
      <span className="meta">{d.settled?'已结账':d.unestimated+' 件未估时'}</span>
    </button>)}
    <a className="btn btn--sm" href={'#/today?d='+day.date}>查看 {day.date.slice(5)} 的安排</a>
    {exceeded>0 && !day.settled && <section className="week-advice stack">
      <strong>预计超出 {formatDuration(exceeded)}</strong>
      {suggested.length ? <>
        <p className="meta">可把 {suggested.length} 件普通事项移到后面有空的日期。保留定时、重要、临期和多次改期的安排。</p>
        {recommended && recommended.after>day.capacity && <p className="meta">调整后仍超出 {formatDuration(recommended.after-day.capacity)}，可再手动调整。</p>}
        <button className="btn btn--sm" disabled={busy} onClick={()=>{
          setChoices(Object.fromEntries(suggested.map(m=>[m.slot.id,m.date])));
          setExpanded(true);
        }}>预览减负建议</button>
      </> : <p className="meta">没有能安全移走的普通事项。可以核对时长，或手动选择其他日期。</p>}
    </section>}
    {!!options.length && !day.settled && day.movable.length>0 && <details open={expanded} onToggle={e=>setExpanded(e.currentTarget.open)}>
      <summary>调整安排 · {day.movable.length} 件可选</summary>
      <p className="meta">保留原时间。必须做、日常、已判定和计时中的安排不参与。未估时事项仅列件数。</p>
      <fieldset className="week-edit" disabled={busy}>
        <label className="row">统一移到<select className="input" value={combinedDate} onChange={e=>{
          setAccepted('');
          const date=e.target.value;
          setDest(days.findIndex(d=>d.date===date));
          setChoices(Object.fromEntries(moves.map(m=>[m.slot.id,date])));
        }}>{!combinedDate && <option disabled value="">已分配到多天</option>}{optionsUI}</select></label>
        {day.movable.map(({slot,task})=><div key={slot.id} className="hairline-b">
          <label className="row">
            <input type="checkbox" checked={!!choices[slot.id]} onChange={e=>choose(slot.id,e.target.checked ? defaultDate : '')}/>
            <span className="task-title">{task?.title}<span className="meta"> · {slot.start_time} {slot.minutes ? formatDuration(slot.minutes) : '未估时'}
              {slot.priority==='important' && ' · 重要'}{task?.due_date && ' · '+task.due_date.slice(5)+' 截止'}</span></span>
          </label>
          {choices[slot.id] && <label className="row meta">单独移到<select className="input" aria-label={task?.title+' 移到'} value={choices[slot.id]} onChange={e=>choose(slot.id,e.target.value)}>{optionsUI}</select></label>}
        </div>)}
      </fieldset>
      {!!moves.length && <div className="stack week-preview" aria-live="polite">
        {errors.length ? errors.map((msg,i)=><p className="warn-line task-title" key={i}>{msg}</p>) : <>
          <strong>调整前后</strong>
          {changes.map(d=><p className="meta" key={d.date}>{d.date.slice(5)}　{formatDuration(d.minutes)} → {formatDuration(d.after)}
            {d.after>d.capacity && ' · 超出 '+formatDuration(d.after-d.capacity)}
            {d.unknown!==d.unestimated && ' · 未估时 '+d.unestimated+' → '+d.unknown+' 件'}</p>)}
          {overload && <label className="row warn-line"><input type="checkbox" checked={accepted===previewKey}
            onChange={e=>setAccepted(e.target.checked ? previewKey : '')}/>已了解目标日超出可用时间，仍按此安排</label>}
        </>}
        <div className="row wrap">
          <button className="btn" disabled={busy} onClick={()=>{setChoices({});setAccepted('');}}>清空选择</button>
          <button className="btn btn--primary grow" disabled={busy || overload && accepted!==previewKey || !!errors.length} onClick={async()=>{
            setBusy(true);
            try {
              const moved=await applyMoves(moves,days,overload && accepted===previewKey);
              await undoable('已顺延 '+moves.length+' 件',moved.revert);
              setChoices({});
              setExpanded(false);
            } catch (e) {invalidate();toast(e instanceof Error ? e.message : '安排有变化，整批未移动');}
            finally {setBusy(false);}
          }}>确认顺延 {moves.length} 件</button>
        </div>
      </div>}
    </details>}
  </div>;
}
