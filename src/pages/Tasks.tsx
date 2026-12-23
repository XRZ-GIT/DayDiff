import { useEffect, useState } from 'react';
import { ChevronRight, Repeat2, ShieldCheck, Search } from 'lucide-react';
import { addDays, isValidDate, localISODate, PLAN_AHEAD_DAYS } from '../core/date';
import { cycleLabels, cycleStatus, holdLabels, isEnded, lastProgress, targetStatus } from '../core/management';
import { BacklogReview, RelatedTasks, reviewReason } from '../ui/TaskAdvice';
import { restoreRemoved, trashList } from '../db/trash';
import { todayLedger } from '../db/day';
import { changeTask, createManaged, decisions, taskIndex, type FileRow, type TaskChange } from '../db/management';
import { saveActivityGroup } from '../db/reportActivity';
import { suggestSteps } from '../db/llm';
import { useModelAvailable, useModelSuggestion } from '../ui/modelSuggestion';
import { DescEdit, editDesc } from '../ui/JudgeCard';
import { useLive, useMinuteClock } from '../ui/live';
import { routeQuery, useHash } from '../ui/route';
import { toast, undoable } from '../ui/toast';
import type { HoldKind, TaskCycle } from '../types';
import '../theme/management.css';

const link = (id:string) => '#/tasks?id='+encodeURIComponent(id);
const filters = ['未结束','待跟进','待安排','等待中','已暂停','未来安排','目标','整理积压','归档'];
function match(r:FileRow,f:string,wall:string) {
  if (f === '归档') return r.archived;
  if (r.archived) return false;
  switch (f) {
    case '待跟进': return r.rank < 3;
    case '待安排': return r.t.hold?.kind === 'later' || !r.t.hold && !r.next;
    case '目标': return r.goal;
    case '整理积压': return !!reviewReason(r,wall);
    case '未结束': return true;
    default: return r.status === f;
  }
}

function summary(r:FileRow) {
  return [r.follow ? '到期跟进' : r.status,r.parent,r.group === '\0' ? null : r.group,
    r.t.hold?.follow || r.next?.date || r.recent,r.next?.start_time,r.t.due_date && r.t.due_date+' 截止'].filter(Boolean).join(' · ');
}

async function save(text:string, fn:()=>Promise<{revert:()=>Promise<void>}>, after?:()=>void) {
  try {
    const result = await fn();
    await undoable(text,result.revert);
    after?.();
  } catch (e) { toast(e instanceof Error ? e.message : '没有保存，请重试'); }
}

export default function TasksPage() {
  const hash = useHash(), params = routeQuery(hash), id = params.get('id');
  const book = todayLedger(), wall = localISODate(useMinuteClock());
  const {data:rows,ready,error} = useLive(() => taskIndex(book,wall),[book,wall],[]);
  const {data:trash} = useLive(trashList,[wall],[]);
  const [q,setQ] = useState(params.get('q') ?? '');
  const [f,setF] = useState(params.get('filter') ?? filters[0]);
  const [limit,setLimit] = useState(40);
  const [draft,setDraft] = useState('');
  useEffect(() => {
    const applyFilter = () => {
      const route = routeQuery(window.location.hash);
      if (!route.has('filter') && !route.has('q')) return;
      setQ(route.get('q') ?? '');
      setF(route.get('filter') ?? filters[0]);
      setLimit(40);
      window.scrollTo(0, 0);
    };
    applyFilter();
    window.addEventListener('daydiff:tasks-filter', applyFilter);
    return () => window.removeEventListener('daydiff:tasks-filter', applyFilter);
  }, [hash]);
  useEffect(() => { window.scrollTo(0,0); },[id]);
  const query = q.trim().toLowerCase();
  const shown = rows.filter(r => query ? [r.t.title,r.parent,r.group,r.t.notes,r.t.due_date,summary(r),
    ...r.timeline.map(p => p.s.date),...r.records.map(l => l.date),...r.t.progress?.map(p => p.note) ?? []]
    .some(v => v && v.toLowerCase().includes(query)) : match(r,f,wall));
  const focus = rows.filter(r => match(r,'待跟进',wall));
  const reviewing=f==='整理积压' && !query;
  const current = rows.find(r => r.t.id === id);
  if (error || !ready) return <p className="page">{error ? '事务没有读到，请重新打开' : '正在整理事务…'}</p>;
  if (id) return <div className="page manager">
    <a href="#/tasks">‹ 全部事务</a>
    {current ? <Detail key={id} r={current} rows={rows} book={book} wall={wall} params={params}/> : <p>事务已移除</p>}
  </div>;
  return <div className="page manager">
    <header className="row spread wrap"><h1 className="page-title">事务</h1>
      <a className="row meta" href="#/routine"><Repeat2 size={16}/>周期日常</a>
      <a className="row meta" href="#/routine?constraints=1"><ShieldCheck size={16}/>长期约束</a>
    </header>
    <label className="manager-search surface row"><Search size={18}/>
      <input type="search" placeholder="搜名称、目标、备注或日期" aria-label="搜索全部事务" value={q} onChange={e => {setQ(e.target.value);setLimit(40);}}/>
    </label>
    {!!focus.length && !query && f !== '待跟进' && <button className="manager-hint row" onClick={() => setF('待跟进')}>
      <strong className="grow">待跟进 · {focus.length} 件</strong>{focus[0].follow ? '跟进日已到' : focus[0].urgent ? '临近截止' : '周期目标'}<ChevronRight size={16}/>
    </button>}
    {!query && <div className="manager-tabs">{filters.filter(k => k === f || k === filters[0] || rows.some(r => match(r,k,wall))).map(k =>
      <button className="chip" key={k} aria-pressed={f === k} onClick={() => {setF(k);setLimit(40);}}>{k}</button>)}</div>}
    {reviewing && (shown.length ? <BacklogReview rows={shown} book={book} wall={wall}/> :
      <p className="card meta">积压事项已整理完。<button className="btn btn--text" onClick={()=>setF(filters[0])}>返回未结束</button></p>)}
    {!reviewing && <>
    <div className="row spread"><strong>{query ? '全部匹配' : f} · {shown.length}</strong>
      <details className="manager-create"><summary>＋ 有空再做</summary>
        <form className="row" onSubmit={e => { e.preventDefault();void save('已放入待安排',()=>createManaged(draft),()=>{setDraft('');setF('待安排');setQ('');}); }}>
          <input className="input grow" value={draft} placeholder="只填名称" onChange={e=>setDraft(e.target.value)}/><button className="btn" disabled={!draft.trim()}>保存</button>
        </form>
      </details>
    </div>
    {shown.length ? <div className="surface manager-list">{shown.slice(0,limit).map(r =>
      <a className="row" href={link(r.t.id)} key={r.t.id}>
        <div className="grow"><strong>{r.t.title}</strong><p className="meta" data-risk={r.rank < 2}>{summary(r)}</p>
          {!r.archived && r.cycle && <p className="meta">{r.cycle.label}</p>}
          {!r.archived && r.t.target && <p className="meta">{targetStatus(r.t,wall)?.label}</p>}
        </div><ChevronRight size={17}/>
      </a>)}</div> : <p className="card meta">{query ? '没有匹配的事务，试试更短的关键词。' : '这里暂时没有事务。随手记下想做的事，等有空再排。'}</p>}
    {shown.length > limit && <button className="btn" onClick={()=>setLimit(limit+40)}>继续查看</button>}
    </>}
    {!!trash.length && <details className="card"><summary>回收站 · {trash.length}</summary>
      <p className="meta">删除的安排保留 30 天。原日已结账时无法还原。</p>
      {trash.map(x=><div className="row manager-line" key={x.cur.id}><div className="grow">{x.title}<p className="meta">{x.cur.date} {x.cur.start_time}</p></div>
        <button className="btn" onClick={()=>void save('已恢复安排',()=>restoreRemoved(x.cur.id))}>还原</button></div>)}</details>}
  </div>;
}

interface DetailProps { r:FileRow; rows:FileRow[]; book:string; wall:string; params:URLSearchParams }
function Detail({r,rows,book,wall,params}:DetailProps) {
  const {t} = r, target = targetStatus(t,wall), ended = isEnded(t);
  const [date,setDate] = useState(wall);
  const onDate = r.timeline.find(p=>p.s.date===date && !p.s.shifted_to_date);
  const available = useModelAvailable(!ended&&!t.parent_id);
  const {ask,reply} = useModelSuggestion<string[]>(t.title);
  const [step,setStep] = useState('');
  const [note,setNote] = useState('');
  const [amount,setAmount] = useState('');
  const [reason,setReason] = useState('');
  const [allFuture,setAllFuture] = useState(false);
  const [kind,setKind] = useState<HoldKind>(t.hold?.kind ?? 'waiting');
  const [follow,setFollow] = useState(t.hold?.follow ?? addDays(wall,1));
  const children = rows.filter(x => x.t.parent_id === t.id);
  const group = rows.filter(x => x.t.id !== t.id && r.group && r.group !== '\0' && x.group === r.group);
  const progressDate = params.get('d') ?? book;
  const change = (text:string,c:TaskChange,after?:()=>void) => save(text,()=>changeTask(t,c,book,wall),after);
  const history = [
    ...r.timeline.map(({s,state}) => ({date:s.date,text:(s.start_time ?? '随时')+' · '+decisions[state]+(s.shifted_to_date ? ' → '+s.shifted_to_date : '')})),
    ...r.records.map(l => ({date:l.date,text:'实录 '+l.minutes+' 分钟'+(l.note ? ' · '+l.note : '')})),
    ...(t.progress ?? []).map(p => ({date:p.date,text:[p.amount && '+'+p.amount+' '+t.target?.unit,p.note,p.reason].filter(Boolean).join(' · ')})),
  ].sort((a,b)=>b.date.localeCompare(a.date));
  const suggestion = ended || t.hold ? null : children.length && children.every(x=>x.done) ? '步骤全部做完，可在下方确认结束整个目标。' :
    t.shift_count >= 3 || r.timeline.filter(p=>p.state==='missed').length >= 2 ? '这件事多次改期或没做，试试拆出一个小步骤。' :
    r.urgent && !r.next && !r.minutes && !t.progress?.length ? '临近截止，还没有启动记录，可以先安排一次。' :
    r.stale ? '已超过 30 天未动，可以暂停或重新安排。' : null;
  return <>
    <header className="stack"><h1 className="page-title">{t.title}</h1><p className="meta">{summary(r)} · 实录 {r.minutes} 分钟</p></header>
    {t.parent_id && <a href={link(t.parent_id)}>所属目标 · {r.parent}</a>}
    <section className="card stack">
      {target && <><strong>{target.label}</strong><progress max={target.total} value={target.value}/><p className="meta">{target.hint}</p></>}
      {r.cycle && <><strong>{r.cycle.label}</strong><p className="meta">按已确认完成的安排统计，未判定的实录留到对账后计入。</p></>}
      {lastProgress(t) && <p>上次进展 · {lastProgress(t)}</p>}
      {t.notes && <p className="meta manager-notes">{t.notes}</p>}
      {suggestion && <p className="meta">{suggestion}</p>}
      {!ended && <div className="manager-schedule row">
        <input type="date" className="input" aria-label="安排日期" value={date} min={wall} max={addDays(book,PLAN_AHEAD_DAYS)} onChange={e=>setDate(e.target.value)}/>
        {onDate && !t.hold ? <a className="btn btn--primary" href={'#/today?d='+date+'&plan='+encodeURIComponent(onDate.s.id)}>查看当天安排</a> :
        <button className="btn btn--primary grow" disabled={!date || date<wall || date>addDays(book,PLAN_AHEAD_DAYS)} onClick={() => void change('已安排到 '+date,{action:'resume',date})}>
          {onDate ? '沿用当天安排' : date === wall ? '今天继续' : '排到这天'}</button>}
        {t.hold && <button className="btn btn--text resume" onClick={()=>void change('已恢复，未新增排期',{action:'resume'})}>只恢复</button>}
      </div>}
    </section>
    <details className="card" open={params.has('progress') || undefined}><summary>记进展</summary>
      <div className="stack"><textarea className="input" rows={2} placeholder="做到哪里？下次从哪开始？" value={note} onChange={e=>setNote(e.target.value)}/>
        {target && <label className="row">本次增加<input type="number" className="input" min={1} value={amount} onChange={e=>setAmount(e.target.value)}/>{target.unit}</label>}
        {(params.has('reason') || r.timeline.filter(x=>['partial','missed'].includes(x.state)).length >= 2) &&
          <select className="input" aria-label="可选原因" value={reason} onChange={e=>setReason(e.target.value)}><option value="">原因选填</option>
            {['时间不够','被打断','等别人回复','步骤不清楚','计划改变'].map(x=><option key={x}>{x}</option>)}</select>}
        <button className="btn btn--primary" disabled={!note.trim() && !amount && !reason} onClick={() => void change('进展已保存',{action:'progress',entry:{
          date:isValidDate(progressDate) ? progressDate : book,at:new Date().toISOString(),note:note.trim(),amount:amount ? Number(amount) : undefined,reason:reason || undefined,slot:params.get('slot') ?? undefined,
        }},()=>{setNote('');setAmount('');setReason('');})}>保存进展</button>
      </div>
    </details>
    {!ended && <details className="card"><summary>等待、暂停或结束</summary><div className="stack">
      <div className="row wrap">{(Object.keys(holdLabels) as HoldKind[]).map(k=><button key={k} className="chip" aria-pressed={kind===k} onClick={()=>setKind(k)}>{holdLabels[k]}</button>)}</div>
      {kind !== 'later' && <label className="row">跟进日（可选）<input type="date" className="input" min={wall} value={follow} onChange={e=>setFollow(e.target.value)}/></label>}
      <p className="meta">保留实录、已判结果和截止日期。{children.length>0 && '结束目标后，独立步骤仍可处理。'}</p>
      {!!r.removable.length && <p className="meta">将收起 {r.removable.length} 条未执行安排 · {r.removable.map(s=>s.date+' '+(s.start_time ?? '')).join('、')}</p>}
      {r.removable.length > 1 && <label className="row"><input type="checkbox" checked={allFuture} onChange={e=>setAllFuture(e.target.checked)}/>确认同时收起以上安排</label>}
      <div className="manager-actions">
        <button className="btn" disabled={r.removable.length>1&&!allFuture} onClick={()=>void change('已设为'+holdLabels[kind],{action:'hold',kind,follow:kind==='later'?undefined:follow||undefined,preview:r.removable})}>设为{holdLabels[kind]}</button>
        <button className="btn btn--done" disabled={r.removable.length>1&&!allFuture} onClick={()=>void change('已结束，保留历史',{action:'finish',preview:r.removable})}>{r.goal?'完成整个目标':'标记完成'}</button>
      </div>
    </div></details>}
    {!t.parent_id && (!ended || !!children.length) && <details className="card" open={!!children.length || undefined}><summary>步骤 · {children.filter(x=>x.done).length} / {children.length}</summary>
      {children.map(x=><a key={x.t.id} className="row spread manager-line" href={link(x.t.id)}>{x.t.title}<span className="meta">{x.status} ›</span></a>)}
      {available && <div className="stack">
        <button className="btn btn--text" disabled={reply?.status==='loading'} onClick={()=>void ask(()=>suggestSteps(t.title))}>
          {reply?.status==='loading'?'正在建议步骤…':'建议步骤 · 仅发送名称'}</button>
        {reply?.status==='empty' && <p className="meta">暂时没有建议，可直接填写。</p>}
        {reply?.status==='ready' && reply.value.map(s=><button key={s} className="chip" onClick={()=>setStep(s)}>{s}</button>)}
      </div>}
      {!ended && <form className="row" onSubmit={e=>{e.preventDefault();void save('已添加步骤',()=>createManaged(step,{},t),()=>setStep(''));}}>
        <input className="input" placeholder="添加一个可单独安排的步骤" value={step} onChange={e=>setStep(e.target.value)}/><button className="btn" disabled={!step.trim()}>添加</button>
      </form>}
    </details>}
    {!ended && <Options key={t.id} r={r} wall={wall} change={change}/>}
    <details className="card"><summary>历史 · {history.length} 条</summary>
      {history.map((x,i)=><p className="manager-line" key={i}><span className="meta">{x.date}　</span>{x.text}</p>)}
      {!history.length && <p className="meta">暂无排期或实录</p>}
    </details>
    {!ended && <RelatedTasks current={r} rows={rows}/>}
    {!!group.length && <details className="card"><summary>同一归组 · {r.group}</summary>
      {group.map(x=><a key={x.t.id} className="manager-line row" href={link(x.t.id)}>{x.t.title} · {x.status}</a>)}</details>}
  </>;
}

function Options({r,wall,change}:{r:FileRow;wall:string;change:(text:string,c:TaskChange)=>Promise<void>}) {
  const {t} = r;
  const [due,setDue] = useState(t.due_date ?? '');
  const [alerts,setAlerts] = useState(t.alerts ?? []);
  const [custom,setCustom] = useState('');
  const [notes,setNotes] = useState(t.notes ?? '');
  const [total,setTotal] = useState(String(t.target?.total ?? ''));
  const [unit,setUnit] = useState(t.target?.unit ?? '');
  const [type,setType] = useState<TaskCycle['type']|''>(t.cycle?.type ?? '');
  const [value,setValue] = useState(String(t.cycle?.value ?? 1));
  const [group,setGroup] = useState(r.group === '\0' ? '' : r.group ?? '');
  // 只同步实际变化的持久化字段，保存其他分组或记录进展时保留未提交的输入。
  useEffect(() => setNotes(t.notes ?? ''), [t.notes]);
  useEffect(() => setGroup(r.group === '\0' ? '' : r.group ?? ''), [r.group]);
  useEffect(() => setDue(t.due_date ?? ''), [t.due_date]);
  const alertKey = JSON.stringify(t.alerts ?? []);
  useEffect(() => { setAlerts(t.alerts ?? []); setCustom(''); }, [alertKey]);
  useEffect(() => setTotal(String(t.target?.total ?? '')), [t.target?.total]);
  useEffect(() => setUnit(t.target?.unit ?? ''), [t.target?.unit]);
  useEffect(() => {
    setType(t.cycle?.type ?? '');
    setValue(String(t.cycle?.value ?? 1));
  }, [t.cycle?.type, t.cycle?.value]);
  const cycle = type ? {type,value:Number(value),start:t.cycle?.type === type ? t.cycle.start : wall} : undefined;
  return <>
    <details className="card"><summary>名称、备注与归组</summary><div className="stack">
      <DescEdit value={t.title} onSave={title=>editDesc({task_id:t.id},title)}/>
      <textarea rows={3} className="input" value={notes} placeholder="备注、清单或链接" onChange={e=>setNotes(e.target.value)}/>
      <button className="btn" onClick={()=>void change('备注已保存',{action:'edit',options:{notes}})}>保存备注</button>
      <p className="meta">归组同步影响报告里的同名事务，各自记录完成情况。</p>
      <input className="input" value={group} maxLength={36} placeholder={r.group === '\0' ? '单独展示' : '目标名称'} onChange={e=>setGroup(e.target.value)}/>
      <div className="row wrap">{['保存归组','单独展示','自动归类'].map((x,i)=><button className="btn" key={x} disabled={!i&&!group.trim()}
        onClick={()=>void save('已更新归组',async()=>({revert:await saveActivityGroup([t.title],i?'':group,i===1)}))}>{x}</button>)}</div>
    </div></details>
    <details className="card"><summary>截止与提醒</summary><div className="stack">
      <input type="date" className="input" aria-label="截止日期" value={due} onChange={e=>setDue(e.target.value)}/>
      {due && <><p className="meta">提前提醒 · 同日合并，上午 9 点发送。手机通知需在设置开启。</p>
        <div className="row wrap">{[...new Set([7,3,1,0,...alerts])].map(n=><button className="chip" key={n} aria-pressed={alerts.includes(n)}
          onClick={()=>setAlerts(alerts.includes(n)?alerts.filter(x=>x!==n):[...alerts,n])}>{n?n+' 天':'当天'}</button>)}</div>
        <label className="row">自定天数<input className="input" type="number" min={0} max={365} value={custom} onChange={e=>setCustom(e.target.value)}/></label></>}
      <button className="btn" onClick={()=>void change('截止与提醒已更新',{action:'edit',options:{due_date:due||null,alerts:custom?Array.from(new Set([...alerts,Number(custom)])):alerts}})}>保存截止设置</button>
    </div></details>
    <details className="card"><summary>数量目标与重复</summary><div className="stack">
      <div className="row"><input className="input" type="number" min={1} placeholder="目标总量" value={total} onChange={e=>setTotal(e.target.value)}/>
        <input className="input" maxLength={12} placeholder="单位，如页" value={unit} onChange={e=>setUnit(e.target.value)}/></div>
      <select className="input" aria-label="重复规则" value={type} onChange={e=>setType(e.target.value as typeof type)}><option value="">不重复</option>
        {Object.entries(cycleLabels).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select>
      {cycle && <><label className="row">{type==='calendar'?'每月几号':type==='interval'?'间隔天数':'次数'}<input type="number" min={1} className="input" value={value} onChange={e=>setValue(e.target.value)}/></label>
        {!!Number(value) && Number(value)<=365 && <p className="meta">{cycleStatus(cycle,[],wall).label} · 提示后自行安排，不产生每日欠账</p>}</>}
      <button className="btn" onClick={()=>void change('目标已保存',{action:'edit',options:{target:total?{total:Number(total),unit:unit.trim()}:undefined,cycle}})}>保存目标</button>
    </div></details>
  </>;
}
