/**
 * 排一件事（design §5 TaskPicker，11-24 与「收集箱」合并成这一处）。
 * 一条输入框，下方实时给推荐标签：像哪件已有的事就点那件，坚持自己写的就用这句新的——
 * 两条路共用同一个补齐层。上一版把补齐放在提交之后（toast 让你先去收集箱），
 * 结果是弹层不关、库里一个字没写；收集箱页本身又被嫌「记一件事要前后跳转」，所以整页删掉。
 * 还没说清的旧事务不再单独成页：它们就在这层里，点开来补。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import { all, get, put } from '../db/db';
import type { NewTask } from '../db/task';
import { MODEL_CATEGORIES, suggestTaskCategory, type ModelCategory } from '../db/llm';
import { todayLedger } from '../db/day';
import { nowMinutes, dayWord, formatDuration, isValidDate, toHM } from '../core/date';
import { parseLines, planTarget, type PlanTarget } from '../core/quicklog';
import { titleSimilar } from '../core/normalize';
import { placeInWindow, type AxisGap } from '../core/axis';
import { windowFrom } from '../core/quicklog';
import { aspectTop } from '../core/reconcile';
import { lookupText } from '../kb/query';
import type { PlanPriority, TaskRow } from '../types';
import { PriorityField } from './PlanPriority';
import { Sheet } from './sheet';
import { EmptyState, Skeleton } from './bits';
import { runAction, useLive } from './live';
import { useModelAvailable, useModelSuggestion } from './modelSuggestion';
import { toast, undoable } from './toast';

const OPEN = new Set(['ready', 'doing', 'vague']);

/** 一句话里读出来的落点，判据全在 `core/quicklog:planTarget`（那里有用例） */
export type { PlanTarget };
export type TaskSelection = { id: string } | Pick<NewTask, 'title' | 'aspect'>;

export interface TaskPickerProps {
  open: boolean;
  date: string;
  calendarDate: string;
  cutHour: number;
  canPlan: boolean;
  startWithDeadline?: boolean;
  advanced?: import('./entry').AdvancedEntry;
  draftTitle?: string;
  draftMinutes?: number;
  /** 本页这天的空隙：只有把落点算出来，「读成」那行才敢写几点，而不是只复述用户说过的词 */
  gaps?: AxisGap[];
  onClose: () => void;
  onPick: (task: TaskSelection, target: PlanTarget | undefined, priority: PlanPriority) => Promise<void>;
  onDeadline: (task: TaskSelection, due: string) => Promise<void>;
  /** 批量：一次粘多行，每行当一句「排一件事」处理 */
  onBatch?: (lines: string[], priority: PlanPriority) => Promise<{ added: number; rejected: string[] }>;
}

export function TaskPicker({ open, date, calendarDate, cutHour, canPlan, startWithDeadline, gaps, onClose, onPick, onDeadline, onBatch, advanced, draftTitle, draftMinutes }: TaskPickerProps) {
  const [text, setText] = useState('');
  const [priority, setPriority] = useState<PlanPriority>('normal');
  const [estimate, setEstimate] = useState('');
  const [mode, setMode] = useState<'plan' | 'deadline' | null>(null);
  const [dueInput, setDueInput] = useState<string | null>(null);
  const [bulk, setBulk] = useState('');
  const [doneBulk, setDoneBulk] = useState(0);
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [category, setCategory] = useState<{ key: string; value: ModelCategory | '' } | null>(null);
  const modelAvailable = useModelAvailable(open);
  const { data: tasks, ready } = useLive(() => all('task'), [open], [] as TaskRow[]);

  useEffect(() => {
    if (!open) {
      setText(''); setEstimate(''); setDoneBulk(0); setCategory(null); setPriority('normal');
      setMode(null); setDueInput(null);
    }
    else if (advanced) { setText(advanced.text); setPriority(advanced.priority ?? 'normal'); }
    else if (draftTitle) { setText(draftTitle); setEstimate(draftMinutes ? String(draftMinutes) : ''); }
  }, [open, advanced, draftTitle, draftMinutes]);

  const minutes = Number(estimate);
  const validEstimate = !estimate || Number.isInteger(minutes) && minutes > 0 && minutes <= 1440;
  const parsed = useMemo(() => advanced && text === advanced.text ? advanced.target
    : draftTitle && text.trim()
    ? { title: text.trim(), date, start_time: null, end_time: null, minutes: validEstimate && minutes ? minutes : null, due_hint: null, due_date: null, deadline_only: false }
    : planTarget(text, date, calendarDate, cutHour, nowMinutes(new Date()))
      ?? (advanced && text.trim() ? { ...advanced.target, title: text.trim() } : null),
    [date, calendarDate, cutHour, advanced, draftTitle, minutes, text, validEstimate]);
  const deadlineMode = !canPlan || (mode ? mode === 'deadline' : !!startWithDeadline || !!parsed?.deadline_only);
  const due = dueInput ?? parsed?.due_date ?? '';
  const canSave = deadlineMode ? isValidDate(due) : validEstimate;

  const newName = (parsed?.title ?? text).trim();
  const categoryKey = open && newName ? date + '\n' + text : '';
  const selectedCategory = category?.key === categoryKey ? category.value : '';
  const { data: dictHit, ready: categoryReady } = useLive(
    () => categoryKey ? lookupText(newName).catch(() => null) : Promise.resolve(null), [categoryKey], null,
  );
  const localAspect = aspectTop(dictHit?.aspect ?? null);
  const localCategory = (Object.keys(MODEL_CATEGORIES) as ModelCategory[]).find(id => id === localAspect);
  const clearLocalCategory = !!localCategory && dictHit?.matched === 'exact' && dictHit.confirmed === 1;
  const canSuggestCategory = modelAvailable && categoryReady && !selectedCategory && !clearLocalCategory;
  const { reply: suggestion, ask: askCategory } = useModelSuggestion<ModelCategory>(canSuggestCategory ? categoryKey : '');
  const shownCategory = selectedCategory || localCategory;
  const to = parsed ?? undefined;
  /** 说「下午开会」而不说几点时，页面会把它排进下午的第一个空档——这里得先把那个点算出来给人看 */
  const from = windowFrom(parsed?.due_hint);
  const land = parsed && !parsed.start_time && parsed.date === date && gaps && from != null
    ? placeInWindow(gaps, from, parsed.minutes)
    : null;

  /** 实时推荐标签：按「这句和哪件已有的事像」排，不按时间也不按字母 */
  const tags = useMemo(() => tasks.filter(t => OPEN.has(t.state) && !t.deadline_completed_on)
    .map(t => ({ t, sim: titleSimilar(newName, t.title) }))
    .filter(x => x.sim.score > 0.2)
    .sort((a, b) => (b.sim.score - a.sim.score) || (b.t.concreteness - a.t.concreteness))
    .slice(0, 6), [tasks, newName]);

  const unclear = useMemo(() => tasks.filter(t => t.state === 'vague' && !t.deadline_tracked)
    .sort((a, b) => a.created_at.localeCompare(b.created_at)).slice(0, 6), [tasks]);
  const shelved = useMemo(() => tasks.filter(t => !t.hold && !t.deadline_completed_on && (t.state === 'someday' || t.state === 'dropped')).slice(0, 6), [tasks]);
  /** 打字之前也得能逛：这一层顶掉的正是原来那一页，只留「没说清」会让人以为自己的事丢了 */
  const mine = useMemo(() => tasks.filter(t => !t.deadline_completed_on && (t.state === 'ready' || t.state === 'doing' || t.deadline_tracked && t.state === 'vague'))
    .sort((a, b) => (a.due_date ?? '9999').localeCompare(b.due_date ?? '9999') || b.updated_at.localeCompare(a.updated_at))
    .slice(0, 8), [tasks]);

  /** 一句话直接入账（11-24 用户：「我输入健身那就只记录健身进去」）：不够"说清"也照样排 */
  async function submit(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    try {
      await action();
    } catch {
      toast('没能保存这件事，请再试一次');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function save(task: TaskSelection) {
    if (canSave) return submit(() => deadlineMode ? onDeadline(task, due) : onPick(task, to, priority));
  }

  function addNew() {
    if (newName) void save(advanced?.taskId && text === advanced.text ? { id: advanced.taskId }
      : { title: newName, aspect: selectedCategory || undefined });
  }

  const browsing = !text.trim();

  return (
    <Sheet
      open={open}
      title={deadlineMode ? '记截止事项' : '排一件事'}
      hint={deadlineMode ? '可以提前完成，截止日当天仍算按时。' : dayWord(date, todayLedger()) + '　说一句话就行'}
      onClose={onClose}
    >
      <label className="field">
        <span className="field__label">这件事</span>
        <input disabled={busy}
          className="input" autoFocus value={text}
          placeholder={deadlineMode ? '如：3天内交报告' : '如：明天下午两点班会，或3天内交报告'}
          onChange={e => setText(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void addNew(); }}
        />
      </label>
      {canPlan && <div className="row wrap gap8" role="group" aria-label="记录方式">
        <button className="btn btn--sm" type="button" aria-pressed={!deadlineMode} disabled={busy} onClick={() => setMode('plan')}>排到某天</button>
        <button className="btn btn--sm" type="button" aria-pressed={deadlineMode} disabled={busy} onClick={() => setMode('deadline')}>只记截止</button>
      </div>}
      {deadlineMode ? <label className="field">
        <span className="field__label">截止日期</span>
        <input className="input num" type="date" value={due} required disabled={busy} onChange={e => setDueInput(e.target.value)} />
      </label> : <PriorityField value={priority} onChange={setPriority} disabled={busy} />}
      {draftTitle && !deadlineMode && <label className="field">
        <span className="field__label">预计分钟数</span>
        <input className="input num" type="number" min={1} max={1440} step={1} value={estimate}
          aria-invalid={!validEstimate} disabled={busy} onChange={e => setEstimate(e.target.value)} />
      </label>}

      {deadlineMode && newName && <p className="meta picker__hint">事项：{newName}</p>}
      {parsed && !deadlineMode && (
        <p className="meta picker__hint">
          读成：{parsed.title}
          {parsed.date !== date ? '　放在' + dayWord(parsed.date, todayLedger()) + ' ' + parsed.date.slice(5).replace('-', '/') : ''}
          {parsed.start_time
            ? '　' + parsed.start_time + (parsed.end_time ? '–' + parsed.end_time : ' 起')
            : land ? '　' + toHM(land.start) + (land.end != null ? '–' + toHM(land.end) : ' 起')
              : parsed.minutes ? '　打算花 ' + formatDuration(parsed.minutes) : ''}
          {parsed.due_date && '　截止 ' + parsed.due_date}
          {!parsed.end_time && !parsed.minutes && '　没定多久，散场再做账'}
        </p>
      )}

      {!deadlineMode && !browsing && !parsed && <p className="meta">这件事会放进「随时可做」。</p>}
      {!ready && <Skeleton rows={3} />}

      {ready && !browsing && (
        <>
          {tags.length > 0 && (
            <div className="col gap8">
              <p className="meta">{deadlineMode ? '选已有事项，更新它的截止日。' : '像是这几件已有的事，点一下就排它：'}</p>
              <div className="row wrap gap8">
                {tags.map(({ t, sim }) => (
                  <button
                    key={t.id} type="button"
                    className="chip"
                    disabled={busy || !canSave}
                    onClick={() => void save({ id: t.id })}
                  >
                    {t.title}
                    <span className="meta num">{sim.hit ? '' : '不太像 · '}{t.estimate_min ? formatDuration(t.estimate_min) : '没定多久'}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          <div className="col gap8 task__edit">
            <details>
              <summary>分类（可选）{shownCategory && ' · ' + MODEL_CATEGORIES[shownCategory]}</summary>
              <label className="field">
                <span className="field__label">类别</span>
                <select className="input" value={selectedCategory} disabled={busy} onChange={e => {
                  setCategory({ key: categoryKey, value: e.target.value as ModelCategory | '' });
                }}>
                  <option value="">{localCategory ? '本机建议「' + MODEL_CATEGORIES[localCategory] + '」' : '按本地规则分类'}</option>
                  {Object.entries(MODEL_CATEGORIES).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                </select>
              </label>
              {canSuggestCategory && <div className="col gap8">
                <p className="meta">点「建议分类」只发送当前标题。含义不清时，类别可先留空。</p>
                <div className="row wrap gap8" aria-live="polite">
                  {!suggestion && <button className="btn btn--sm" type="button" disabled={busy} onClick={() => void askCategory(() => suggestTaskCategory(newName))}>建议分类</button>}
                  {suggestion?.status === 'loading' && <span className="meta">正在获取分类建议…</span>}
                  {suggestion?.status === 'empty' && <span className="meta">没有可用的分类建议，可以手动选择或直接排期。</span>}
                  {suggestion?.status === 'ready' && <>
                    <span className="meta">建议为「{MODEL_CATEGORIES[suggestion.value]}」</span>
                    <button className="btn btn--sm" type="button" disabled={busy} onClick={() => setCategory({ key: categoryKey, value: suggestion.value })}>采用分类</button>
                  </>}
                </div>
              </div>}
            </details>
            <button className="btn btn--primary" type="button" disabled={!newName || busy || !canSave} onClick={addNew}>
              <Plus size={14} aria-hidden="true" />{deadlineMode ? '保存截止事项' : '就排这件' + dayWord(to?.date ?? date, todayLedger())}
            </button>
          </div>
        </>
      )}

      {ready && browsing && !deadlineMode && (
        <>
          {mine.length > 0 && (
            <div className="col gap8">
              <p className="meta">手头说得清的事，点一下就排：</p>
              <div className="row wrap gap8">
                {mine.map(t => (
                  <button key={t.id} type="button" className="chip chip--ok" disabled={busy} onClick={() => void save({ id: t.id })}>
                    {t.title}
                    <span className="meta num">{t.estimate_min ? formatDuration(t.estimate_min) : '没定多久'}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          {unclear.length > 0 && (
            <div className="col gap8">
              <p className="meta">只写了一句话的 {unclear.length} 件，点一下就排进去：</p>
              {unclear.map(t => (
                <div className="card task" key={t.id} data-state={t.state}>
                  <div className="row">
                    <span className="grow task__title">{t.title}</span>
                    <button className="btn btn--sm" type="button" disabled={busy} onClick={() => void save({ id: t.id })}>排进去</button>
                  </div>
                  <p className="meta">{(t.notes ?? '').slice(0, 40) || '先记了一句，细节以后想补就补。'}</p>
                </div>
              ))}
            </div>
          )}
          {shelved.length > 0 && (
            <div className="col gap8">
              <p className="meta">搁下的（改天再说／已放弃），捞回来重说一遍：</p>
              <ul className="list">
                {shelved.map(t => (
                  <li key={t.id} className="row spread">
                    <span className={t.state === 'dropped' ? 'struck' : ''}>{t.title}</span>
                    <button
                      className="btn btn--sm btn--quiet" type="button"
                      onClick={async () => {
                        const cur = await get('task', t.id);
                        if (!cur) return;
                        const before = { ...cur };
                        await runAction(async () => { await put('task', { ...cur, state: 'vague', updated_at: new Date().toISOString() }); });
                        await undoable('已捞回来，重说一遍就行', async () => { await put('task', before); });
                      }}
                    >捞回来</button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {onBatch && (
            <div className="col gap8 bulk">
              <label className="field">
                <span className="field__label">一次粘几行（一行一件）</span>
                <textarea
                  className="input" rows={4} value={bulk} disabled={busy}
                  placeholder={'周三 14:00 班会\n晚上 跑步 30 分钟\n明早 背 50 个单词'}
                  onChange={e => setBulk(e.target.value)}
                />
              </label>
              <button
                className="btn" type="button" disabled={!bulk.trim() || busy}
                onClick={() => void submit(async () => {
                  const result = await onBatch(parseLines(bulk), priority);
                  setDoneBulk(result.added);
                  setBulk(result.rejected.join('\n'));
                })}
              >保存这几行</button>
              {doneBulk > 0 && <p className="meta">已保存 {doneBulk} 件。</p>}
            </div>
          )}
          {!tasks.length && (
            <EmptyState title="手里还没有事" hint="想到什么先写一句，写多少算多少。" />
          )}
        </>
      )}
    </Sheet>
  );
}
