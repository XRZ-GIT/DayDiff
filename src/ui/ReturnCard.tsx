import { useState } from 'react';
import { type recoveryQueue, resolveOldTask, type OldTask } from '../db/recovery';
import { enterBook } from '../db/returnState';
import { runAction } from './live';
import { Sheet } from './sheet';
import { toast, undoable } from './toast';

export function ReturnCard({ book, data, error }: {
  book: string; data: Awaited<ReturnType<typeof recoveryQueue>> | null; error: Error | null;
}) {
  const [panel, setPanel] = useState<'recent' | 'all' | null>(null);
  const [editing, setEditing] = useState('');
  const [completed, setCompleted] = useState('');
  const [busy, setBusy] = useState(false);
  if (error) return <p className="meta">暂时无法读取旧事项，今天仍可正常记录。</p>;
  if (!data) return null;
  const { gap, pendingDates, items, recent, yesterday, dismissed } = data;
  const quick = gap === 1 && pendingDates.includes(yesterday);
  const welcome = !dismissed && gap >= 2 && (!!recent.length || !!pendingDates.length);
  const rows = panel === 'recent' ? recent : items;
  const close = () => { setPanel(null); setEditing(''); setCompleted(''); };

  async function save(item?: OldTask, action?: Parameters<typeof resolveOldTask>[2]) {
    if (busy) return;
    setBusy(true);
    try {
      if (!item || !action) {
        await runAction(() => enterBook(book, true));
        close();
        toast('已收起旧账，历史记录仍可查阅', undefined, true);
        return;
      }
      const change = await resolveOldTask(item, book, action, completed || null);
      if (!change) { toast('事项已有变动，请刷新后重试'); return; }
      setEditing('');
      setCompleted('');
      await undoable(action === 'plan' ? (change.date === book ? '已排进今天' : '今日已结账，已排进明天')
        : action === 'done' ? '已完成，保留原始记录' : '已停止安排', change.revert);
    } catch { toast('未能保存，请重试'); }
    finally { setBusy(false); }
  }

  return <>
    {quick && <a className="card row spread" href={'#/reconcile?d=' + yesterday}>昨天还有记录待核对<span>快速结账 ›</span></a>}
    {welcome && <section className="card return-card col gap8">
      <strong>{gap >= 4 ? '欢迎回来' : '前几天的记录'}</strong>
      <span className="meta">距上次使用 {gap} 天{gap >= 30 ? '，旧事项已收好，今天可以重新开始。'
        : recent.length ? '，有 ' + recent.length + ' 件旧事项可整理。' : '，有记录可回看。'}空白日无需补账。</span>
      <div className="row wrap gap8">
        <button type="button" className="btn btn--sm" onClick={() => setPanel('recent')}>整理旧事项</button>
        <button type="button" disabled={busy} className={'btn btn--sm ' + (gap >= 30 ? 'btn--primary' : 'btn--text')}
          onClick={() => void save()}>从今天开始</button>
      </div>
    </section>}
    {!!data.undated.length && <details className="deadline-history">
      <summary className="meta">已完成 · 日期未知 {data.undated.length} 件</summary>
      <ul>{data.undated.map(t => <li className="task-title" key={t.id}>{t.title}</li>)}</ul>
    </details>}
    {items.some(item => item.archived) && (!welcome || items.length > recent.length) &&
      <button type="button" className="btn btn--text btn--sm" onClick={() => setPanel('all')}>历史待整理 · {items.length} 件</button>}
    <Sheet open={!!panel} onClose={close} actionFeedback title="整理旧事项" hint="同一事项只显示一次。保留原始判定，未记录的日子不算没做。">
      {pendingDates.map(date => <a key={date} href={'#/reconcile?d=' + date} onClick={close} className="meta">{date} · 查看当日记录 ›</a>)}
      {rows.map(item => <div key={item.task.id} className="card col gap8">
        <strong className="task-title">{item.task.title}</strong>
        <span className="meta">原计划 {item.latest}{item.source.priority === 'must' ? ' · 必须做' : item.source.priority === 'important' ? ' · 重要' : ''}
          {item.partial && ' · 已完成一部分'}{item.archived && ' · 已归档'}</span>
        {editing === item.task.id ? <>
          <label className="field">完成日期（记不清可以留空）
            <input className="input" type="date" max={book} value={completed} onChange={event => setCompleted(event.target.value)} />
          </label>
          <div className="row gap8">
            <button type="button" className="btn btn--sm btn--primary" disabled={busy || completed > book}
              onClick={() => void save(item, 'done')}>{completed ? '确认完成' : '完成日期未知'}</button>
            <button type="button" className="btn btn--sm" onClick={() => { setEditing(''); setCompleted(''); }}>取消</button>
          </div>
        </> : <div className="row wrap gap8">
          <button type="button" className="btn btn--sm" disabled={busy} onClick={() => { setEditing(item.task.id); setCompleted(''); }}>已完成</button>
          <button type="button" className="btn btn--sm" disabled={busy} onClick={() => void save(item, 'plan')}>继续安排</button>
          <button type="button" className="btn btn--sm btn--text" disabled={busy} onClick={() => void save(item, 'drop')}>不再做</button>
        </div>}
      </div>)}
      {!rows.length && <p className="meta">没有需要继续安排的旧事项。</p>}
      <button type="button" className="btn" disabled={busy} onClick={() => panel === 'recent' ? void save() : close()}>
        {panel === 'recent' && rows.length ? '其余暂时归档' : '完成整理'}</button>
    </Sheet>
  </>;
}
