/**
 * 日历导入的预览（design §5 ImportPreview）。
 * 必须先看清「哪些是新的、哪些已经有了」再落库：教务/日历里混着私人事件，
 * 静默导入是这一条流程最容易做错的地方。
 */
import { useState } from 'react';
import { Upload } from 'lucide-react';
import { inspectIcs, previewImport, reasonLabel, type ImportRow, type RejectedRow } from '../core/ics';
import { isSingleDayRoutine } from '../core/routine';
import { all } from '../db/db';
import { saveCalendarImport } from '../db/routine';
import type { RoutineContext, RoutineRow } from '../types';
import { Sheet } from './sheet';
import { EmptyState } from './bits';
import { invalidate, useLive } from './live';
import { toast, undoable } from './toast';

export function ImportPreview({ ctx, onClose }: { ctx: RoutineContext; onClose: () => void }) {
  const [text, setText] = useState('');
  const [rows, setRows] = useState<ImportRow[]>([]);
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const [dropped, setDropped] = useState<RejectedRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { data: existing, ready, error: loadError } = useLive(() => all('routine'), [], [] as RoutineRow[]);

  const parse = () => {
    const { events, rejected } = inspectIcs(text);
    setRows(previewImport(events, existing, ctx));
    setPicked({});
    setDropped(rejected);
    setError(!events.length && !rejected.length ? '没读到日程。请检查 .ics 文件或粘贴的内容。' : '');
  };

  function replaceText(value: string) {
    setText(value);
    setRows([]);
    setPicked({});
    setDropped([]);
    setError('');
  }

  const want = (r: ImportRow): boolean => r.status !== 'dup' && (picked[r.draft.id] ?? (r.status === 'new'));
  const changes = rows.filter(want);
  const commit = async () => {
    if (!changes.length || busy) return;
    setBusy(true);
    setError('');
    try {
      const revert = await saveCalendarImport(changes);
      const corrected = changes.filter(change => change.previous).length;
      const added = changes.length - corrected;
      const message = [added ? '已导入 ' + added + ' 条日程' : '', corrected ? '已修正 ' + corrected + ' 条旧日程' : ''].filter(Boolean).join(' · ');
      onClose();
      await undoable(message, async () => {
        try {
          if (!await revert()) toast('日程已有后续改动，无法撤销导入');
        } catch {
          toast('没能撤销导入');
        }
      });
    } catch {
      invalidate();
      setRows([]);
      setError('导入未保存。请重新解析并核对后再试。');
      setBusy(false);
    }
  };

  const unnamed = rows.filter(r => r.draft.title === '未命名日程').length;
  const counts = {
    new: rows.filter(r => r.status === 'new').length,
    conflict: rows.filter(r => r.status === 'conflict').length,
    dup: rows.filter(r => r.status === 'dup').length,
    update: rows.filter(r => r.status === 'update').length,
  };

  return (
    <Sheet
      open
      title="从日历文件导入"
      hint="支持 .ics 文件。核对单次日期、重复安排和取消日期，再保存勾选的日程。"
      onClose={onClose}
      dismissible={!busy}
      footer={(
        <>
          <button className="btn btn--primary" type="button" disabled={busy || !changes.length} onClick={() => void commit()}>
            {busy ? '保存中…' : '保存所选 ' + changes.length + ' 条'}
          </button>
          <button className="btn" type="button" disabled={busy || !ready || !!loadError || !text.trim()} onClick={parse}>先解析看看</button>
        </>
      )}
    >
      <div className="col">
        {rows.length > 0 && (
          <div className="row wrap gap8">
            <span className="meta num" data-count-new={counts.new} data-count-conflict={counts.conflict} data-count-dup={counts.dup}>
              识别 {rows.length} 条 · 新增 {counts.new} · 时段冲突 {counts.conflict} · 重复 {counts.dup}
              {counts.update > 0 && ' · 可修正 ' + counts.update + ' 条'}
            </span>
            {unnamed > 0 && <span className="meta warn-line" data-unnamed={unnamed}>{unnamed} 条没标题，先占了「未命名日程」，导入后记得改名</span>}
          </div>
        )}
        <label className="row btn chip" htmlFor="ics-file">
          <Upload size={13} aria-hidden="true" />选 .ics 文件
          <input
            id="ics-file" type="file" accept=".ics,text/calendar" style={{ display: 'none' }} disabled={busy}
            onChange={async e => {
              const f = e.target.files?.[0];
              if (!f) return;
              try { replaceText(await f.text()); }
              catch { setError('没能读取文件，请重新选择。'); }
            }}
          />
        </label>
        <textarea className="input field--wide" rows={5} placeholder="或把 .ics 文本粘贴到这里" value={text} disabled={busy} onChange={e => replaceText(e.target.value)} />
        {(error || loadError) && <p className="meta warn-line" role="alert">{error || '没能读取本机的日程。请关闭后重试。'}</p>}
        {dropped.length > 0 && (
          <p className="meta warn-line" data-dropped={dropped.length}>
            未导入 {dropped.length} 条
            {dropped.slice(0, 3).map(r => ' ' + r.title + '（' + reasonLabel(r.reason) + '）').join('、')}
            {dropped.length > 3 ? ' …' : ''}
          </p>
        )}
        {rows.length === 0 && <EmptyState title="还没解析出事件" hint="粘贴或选文件之后点「先解析看看」。" />}
        <ul className="col import">
          {rows.map((r, i) => (
            <li
              className={'import__row row' + (r.status === 'dup' ? ' import__dup' : '') + (r.status === 'conflict' ? ' import__conflict' : '') + (want(r) ? '' : ' is-off')}
              key={r.draft.id + i}
            >
              <button
                className="check" type="button" aria-pressed={want(r)} disabled={busy || r.status === 'dup'}
                aria-label={(want(r) ? '不导入：' : '导入：') + r.draft.title}
                onClick={() => setPicked({ ...picked, [r.draft.id]: !want(r) })}
              >{want(r) ? '✓' : ''}</button>
              <span className="grow">
                <span className="block--title">{r.draft.title}</span>
                <span className="meta num">
                  {r.draft.start_time}–{r.draft.end_time <= r.draft.start_time ? '次日 ' : ''}{r.draft.end_time}
                  {isSingleDayRoutine(r.draft) ? ' · 仅 ' + r.draft.start_date
                    : r.occurrences.length ? ' · 前几次 ' + r.occurrences.join('、') : ' · 当前导入范围内没有安排'}
                  {r.draft.cancel_dates.length > 0 && <><br />已取消 {r.draft.cancel_dates.slice(0, 3).join('、')}
                    {r.draft.cancel_dates.length > 3 && ' 等 ' + r.draft.cancel_dates.length + ' 天'}</>}
                </span>
              </span>
              <span className={'chip chip-sm' + (r.status === 'conflict' ? ' chip--warn' : '')}>{r.status === 'new' ? '新增' : r.why}</span>
            </li>
          ))}
        </ul>
        {(counts.conflict > 0 || counts.update > 0) && <p className="meta">时间有冲突的日程和旧日程修正需勾选后保存。</p>}
      </div>
    </Sheet>
  );
}
