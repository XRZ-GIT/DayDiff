import { normalize, titleSimilar, median, quantile } from './normalize';
import type { LogEntryRow, TaskRow } from '../types';

export type Identity = { title:string; group?:string; parent_id?:string|null };
export function goalLabel(t:Identity) {
  if (t.group==='\0') return '';
  return t.group || /^【([^】]{2,36})】\s*\S/.exec(t.title)?.[1]?.trim() || '';
}

// 去掉轻量修饰，保留人名、项目编号、数量和否定词。
function signature(title:string) {
  const text = normalize(title).replace(/^(?:记得|需要|准备去|帮我|今天|明天)/,'')
    .replace(/一下$|一趟$/,'').replace(/购买|采购|买来/g,'买').replace(/撰写|编写/g,'写')
    .replace(/锻炼身体|健身训练/g,'健身').replace(/阅读书籍|看书/g,'阅读');
  const action = /^(?:整理|完成|修改|提交|准备|更新|核对|检查|发送|打印|收集|完善|复习|学习|练习|买|写|读|阅读)/.exec(text)?.[0];
  return { text, action, subject:action ? text.slice(action.length) : text };
}
export function related(a:Identity,b:Identity) {
  const x=normalize(a.title), y=normalize(b.title);
  if (!x || !y) return null;
  const ga=goalLabel(a), gb=goalLabel(b);
  if (a.parent_id && b.parent_id && a.parent_id!==b.parent_id) return null;
  if (ga && gb && normalize(ga)!==normalize(gb)) return null;
  if (x===y) return '同名';
  if (a.group==='\0' || b.group==='\0') return null;
  if (ga && gb || a.parent_id && a.parent_id===b.parent_id) return '同一目标';
  const p=signature(x),q=signature(y);
  if (p.text===q.text && p.text.length>=2) return '可能重复';
  if (Math.min(p.text.length,q.text.length)<4 || Math.max(x.length,y.length)>100 ||
      /不|勿|别|禁止|取消/.test(x+y) || x.match(/\d+/g)?.join()!==y.match(/\d+/g)?.join()) return null;
  if (p.subject===q.subject && p.subject.length>=4) return '目标相近';
  if (p.action===q.action && titleSimilar(p.text,q.text).score>=.8) return '可能重复';
  return null;
}

export function historySamples(logs:LogEntryRow[], tasks:TaskRow[], names:Map<string,string>, book:string, ignored:Set<string>) {
  const index=new Map(tasks.map(t=>[t.id,t]));
  const samples=new Map<string,Identity & {date:string;minutes:number}>();
  for (const l of logs) {
    if (l.date>=book || !(l.confidence>=.8) || !Number.isFinite(l.minutes) || l.minutes<=0 || l.minutes>=1440 || ignored.has(l.id) || l.routine_id) continue;
    const t=l.task_id ? index.get(l.task_id) : undefined;
    const title=t?.title ?? l.note ?? '';
    if (!normalize(title)) continue;
    // 同一任务在同一天暂停、继续产生的片段只贡献一个样本。
    const key=JSON.stringify([l.date,l.task_id ?? l.id]);
    const sample=samples.get(key) ?? {title,group:names.get(normalize(title)),parent_id:t?.parent_id,date:l.date,minutes:0};
    sample.minutes+=l.minutes;
    samples.set(key,sample);
  }
  return [...samples.values()].filter(s=>s.minutes<1440).sort((a,b)=>b.date.localeCompare(a.date));
}

export function estimateFor(task:Identity, samples:ReturnType<typeof historySamples>) {
  if (!normalize(task.title)) return null;
  const direct:number[]=[], other:number[]=[];
  const action=signature(task.title).action;
  for (const s of samples) {
    const kind=related(task,s);
    if (kind==='同名') direct.push(s.minutes);
    else if (kind==='可能重复' || kind==='同一目标' && (!action || !signature(s.title).action || action===signature(s.title).action)) other.push(s.minutes);
    if (direct.length>=20) break;
  }
  const values=(direct.length>=3 ? direct : direct.concat(other)).slice(0,20);
  if (values.length<3) return null;
  const minutes=Math.round(median(values)!);
  const spread=quantile(values,.75)!-quantile(values,.25)!;
  if (spread>minutes) return null;
  return {minutes,count:values.length,source:direct.length>=3?'同名':'同类'};
}
