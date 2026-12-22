import { ChevronRight, Sparkles } from 'lucide-react';
import { weeklyStory } from '../db/llm';
import { useModelSuggestion } from './modelSuggestion';
import '../theme/reportMoments.css';

export function WeeklyStory({ scenes, available, changed, evidence }: {
  scenes: string[]; available: boolean; changed: boolean; evidence: string;
}) {
  const key = !changed && available && scenes.length ? JSON.stringify([evidence, scenes]) : '';
  const { reply, ask } = useModelSuggestion<string>(key);
  const story = reply?.status === 'ready' ? reply.value : null;
  return <details className="card report-details week-story">
    <summary className="disclosure-heading">每周生活故事<ChevronRight size={18} aria-hidden="true" /></summary>
    {changed ? <p className="meta">更新报告后再来读这周的故事。</p> : !scenes.length
      ? <p className="meta">这周还没有已结账的完成或推进记录。</p>
      : <>
        <p className="week-story__text" aria-live="polite">{story ?? '这一周，你' + scenes.slice(0, 3).map((scene, i) => (i === 1 ? '你还' : i === 2 ? '你也' : '') + scene).join('。') + '。'}</p>
        <p className="meta">{story ? '模型编排 · ' : '本机整理 · '}只选取该周已结账的片段</p>
        {available && <>
          <details className="report-subsection">
            <summary>查看将发送的 {scenes.length} 条片段</summary>
            <ol className="col gap8">{scenes.map(scene => <li key={scene} className="task-title">{scene}</li>)}</ol>
          </details>
          <p className="meta">点下方按钮才会把片段中的名称、进展和实录时长发给已配置的模型，由它选择片段、顺序和串联方式。</p>
          <button type="button" className="btn btn--sm" disabled={!key || reply?.status === 'loading'} onClick={() => void ask(() => weeklyStory(scenes))}>
            <Sparkles size={14} aria-hidden="true" />{reply?.status === 'loading' ? '正在编排…' : story ? '重新编排' : '用模型编排故事'}
          </button>
          {reply?.status === 'empty' && <p role="status" className="meta">这次没能编排，仍显示本机整理的故事。</p>}
        </>}
      </>}
  </details>;
}
