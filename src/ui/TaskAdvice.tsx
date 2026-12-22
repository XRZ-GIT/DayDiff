import { useMemo, useState } from 'react';
import { addDays, diffDays } from '../core/date';
import { goalLabel, related } from '../core/advice';
import { lastProgress } from '../core/management';
import { changeTask, type FileRow } from '../db/management';
import { saveActivityGroup } from '../db/reportActivity';
import { MODEL_TASK_LIMIT, suggestSharedGoal } from '../db/llm';
import { useModelAvailable, useModelSuggestion } from './modelSuggestion';
import { toast, undoable } from './toast';

const link=(r:FileRow)=>'#/tasks?id='+encodeURIComponent(r.t.id);
const identity=(r:FileRow)=>({title:r.t.title,group:r.group,parent_id:r.t.parent_id});

export function RelatedTasks({current,rows}:{current:FileRow;rows:FileRow[]}) {
  const [pick,setPick]=useState('');
  const [label,setLabel]=useState('');
  const local=useMemo(()=>rows.flatMap(other=>{
    if (other.archived || other.t.id===current.t.id || current.group && current.group===other.group) return [];
    const kind=related(identity(current),identity(other));
    return kind ? [{other,kind}] : [];
  }).sort((a,b)=>Number(b.kind==='同名')-Number(a.kind==='同名')).slice(0,4),[current,rows]);
  const enabled=useModelAvailable(!current.parent && !current.group && !current.archived && !goalLabel(identity(current)));
  const candidates=enabled ? rows.filter(r=>!r.archived && !r.parent && r.group!=='\0' && r.t.id!==current.t.id &&
    !local.some(m=>m.other.t.id===r.t.id)).sort((a,b)=>Number(b.t.aspect===current.t.aspect)-Number(a.t.aspect===current.t.aspect)).slice(0,MODEL_TASK_LIMIT) : [];
  const titles=candidates.map(r=>r.t.title);
  const {ask,reply}=useModelSuggestion<number>(JSON.stringify([current.t.title,titles]));
  const candidate=reply?.status==='ready' && candidates[reply.value];
  const matches=candidate ? [{other:candidate,kind:'建议核对目标'},...local] : local;
  if (!matches.length && !candidates.length) return null;
  return <details className="card"><summary>{matches.length ? '可能相关 · '+matches.length+' 件' : '查找相近目标'}</summary>
    {!!candidates.length && <details className="stack">
      <summary className="meta">智能查找 · 查看将发送的名称</summary>
      <p className="meta">仅发送「{current.t.title}」和以下候选名称，不发送备注、进展或用时。</p>
      <p className="meta">{titles.join('、')}</p>
      <button className="btn btn--sm" disabled={reply?.status==='loading'} onClick={()=>void ask(()=>suggestSharedGoal(current.t.title,titles))}>
        {reply?.status==='loading'?'正在查找…':'发送名称并查找'}</button>
      {reply?.status==='empty' && <p className="meta">没有可靠建议，仍可自行归组。</p>}
    </details>}
    {matches.map(({other,kind})=>{
      const fixed=goalLabel(identity(current)) || goalLabel(identity(other));
      const canGroup=kind!=='同名' && kind!=='同一目标' && !current.parent && !other.parent;
      return <div key={other.t.id} className="manager-line stack">
        <a className="row spread" href={link(other)}>{other.t.title} ›</a>
        <p className="meta">{kind} · {other.status} · {other.next?.date ?? other.recent}</p>
        {canGroup && (pick===other.t.id ? <div className="stack">
          <input className="input" aria-label="归组名称" maxLength={36} value={label} disabled={!!fixed} onChange={e=>setLabel(e.target.value)}/>
          <p className="meta">这两个名称及其同名记录将归到一起，排期、进展和完成状态各自保留。</p>
          <div className="row wrap"><button className="btn" onClick={()=>setPick('')}>取消</button>
            <button className="btn btn--primary" disabled={!label.trim()} onClick={async()=>{
              try {
                const undo=await saveActivityGroup([current.t.title,other.t.title],label);
                setPick('');
                await undoable('已归入「'+label.trim()+'」',undo);
              } catch {toast('未能保存归组');}
            }}>确认归组</button></div>
        </div> : <button className="btn btn--sm" onClick={()=>{setPick(other.t.id);setLabel(fixed || current.t.title.slice(0,36));}}>归到同一目标</button>)}
      </div>;
    })}
  </details>;
}

export function reviewReason(r:FileRow,wall:string) {
  if (r.timeline.some(p=>p.s.date>=wall && !p.s.shifted_to_date) || r.archived || r.t.hold && r.t.hold.kind!=='later' || r.next || r.removable.length) return '';
  if (r.t.due_date && r.t.due_date<=wall) return '已到截止日，先核对期限';
  let missed=0, shifted=0, partial=0;
  for (let i=r.timeline.length-1;i>=0;i--) {
    const {s,state}=r.timeline[i];
    if (state==='done' || state==='done_inferred' || s.date<(r.t.progress?.at(-1)?.date ?? '')) break;
    if (state==='missed') missed++;
    if (state==='partial') partial++;
    if (state==='shifted' && !s.shifted_after_close) shifted++;
  }
  if (missed>=2) return '有 '+missed+' 次明确没做，试试先拆一个小步骤';
  if (partial>=2) return '有 '+partial+' 次没做完，先看看上次进展';
  if (shifted>=3) return '主动改期 '+shifted+' 次，可重新选日期';
  if (r.stale) return diffDays(r.recent,wall)+' 天没有更新';
  return '';
}

export function BacklogReview({rows,book,wall}:{rows:FileRow[];book:string;wall:string}) {
  const [skipped,setSkipped]=useState<string[]>([]);
  const [busy,setBusy]=useState(false);
  const pending=rows.filter(r=>!skipped.includes(r.t.id)).sort((a,b)=>a.rank-b.rank || a.recent.localeCompare(b.recent));
  const r=pending[0];
  if (!r) return <div className="card row spread">本轮已看完<button className="btn" onClick={()=>setSkipped([])}>再看一次</button></div>;
  const follow=addDays(wall,7);
  async function act(resume:boolean) {
    setBusy(true);
    try {
      const result=await changeTask(r.t,resume ? {action:'resume',date:wall} :
        {action:'hold',kind:'paused',follow,preview:[]},book,wall);
      await undoable(resume ? result.added ? '已排入今天' : '已沿用原安排' : '已暂停，'+follow+' 跟进',result.revert);
    } catch(e) {toast(e instanceof Error ? e.message : '请重新查看安排');}
    finally {setBusy(false);}
  }
  return <section className="card stack" aria-live="polite">
    <p className="meta">逐件整理 · 剩 {pending.length} 件</p>
    <p className="meta">点名称可查看历史、拆步骤或另选日期。跳过只对本轮生效。</p>
    <a className="card-title row spread" href={link(r)}>{r.t.title} ›</a>
    <p>{reviewReason(r,wall)}</p>
    {lastProgress(r.t) && <p className="meta">上次进展 · {lastProgress(r.t)}</p>}
    <div className="row wrap">
      <button className="btn btn--primary" disabled={busy} onClick={()=>void act(true)}>今天继续</button>
      {(!r.t.due_date || r.t.due_date>=follow) && <button className="btn" disabled={busy} onClick={()=>void act(false)}>暂停一周</button>}
      <button className="btn btn--text" disabled={busy} onClick={()=>setSkipped(old=>[...old,r.t.id])}>先跳过</button>
    </div>
  </section>;
}
