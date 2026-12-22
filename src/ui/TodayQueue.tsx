import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowRight, Clock, ListTodo, Search, Shuffle } from 'lucide-react';
import { formatDuration, offsetOfMinute, parseHM, toHM } from '../core/date';
import { arrange, closedGroup, labels, matches, pending, restorePosition, type Filter } from '../core/todayQueue';
import { nextAppointment, type DayBlock, type DayView, type ListRow } from '../db/day';
import { waitingBySlot } from '../db/todayQueue';
import { ListTrack } from './ListTrack';
import { PriorityMark } from './PlanPriority';
import { useLive } from './live';
import { Section } from './bits';
import { toast } from './toast';
import { replaceRouteQuery, routeQuery } from './route';
import '../theme/queue.css';

const Week = lazy(()=>import('./Week'));
type Preferences = { date: string; pins: string[]; order: string[] };
const KEY = 'daydiff.todayOrder';
function read(date: string): Preferences {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (saved?.date === date && Array.isArray(saved.pins) && Array.isArray(saved.order)) return saved;
  } catch { /* 隐私模式只在当前页面记住顺序 */ }
  return { date, order: [], pins: [] };
}

type Props = {
  view: DayView; wall: string; now: number; misses: ReadonlyMap<string, number>;
  due: number; timeline: boolean; selecting: boolean; jump: string | null; focus: boolean;
  onPromote: (r: ListRow) => void; onBlock: (b: DayBlock) => void; children: ReactNode;
};

export default function TodayQueue({ view, wall, now, misses, due, timeline, selecting, jump, focus, onPromote, onBlock, children }: Props) {
  const { date, list_rows: list, cut_hour: cut, settled } = view;
  const today = view.is_today && !settled;
  const [prefs, setPrefs] = useState(() => read(date));
  const latest = useRef(prefs);
  const revisions = useRef(new Map<string, symbol>());
  const [batch, setBatch] = useState(0);
  const [filter, setFilter] = useState<Filter>('all');
  const [week,setWeek] = useState(false);
  const [showSpare,setShowSpare] = useState(false);
  const [spare,setSpare] = useState<number|null>(null);
  const [search, setSearch] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [history, setHistory] = useState(false);
  const [judged, setJudged] = useState(false);
  const [target, setTarget] = useState('');
  const timed = view.blocks.flatMap(b => b.kind === 'plan' && b.slot ? [{ slot: b.slot, task: b.task ?? null, item: b.item, block: b }] : []);
  const slots = [...list, ...timed].map(r => r.slot);
  const { data: ages, error } = useLive(() => today ? waitingBySlot(slots) : Promise.resolve(new Map<string, number>()),
    [today, slots.filter(s => s.shifted_from_id).map(s => s.id).join('|')], new Map<string, number>());
  function describe(r: ListRow, title?: string) {
    return { ...r, title: title ?? r.task?.title ?? r.item?.title ?? '', due: r.task?.due_date ?? null,
      age: ages.get(r.slot.id) ?? 0, misses: misses.get(r.slot.task_id ?? '') ?? 0, shifts: r.task?.shift_count ?? 0 };
  }
  const rows = list.map(r => describe(r));
  const blocks = timed.map(r => ({ ...describe(r, r.block.title), block: r.block }));
  const all = [...rows, ...blocks];
  const open = all.filter(r => pending(r.item));
  const ids = new Set(rows.filter(r => pending(r.item)).map(r => r.slot.id));
  const pins = prefs.pins.filter(id => ids.has(id));
  const clock = offsetOfMinute(now, cut);
  const upcoming = view.timer ? undefined : nextAppointment(view, now);
  const starts = list.flatMap(r => r.slot.start_time && pending(r.item) ? [offsetOfMinute(parseHM(r.slot.start_time), cut)] : []);
  const free = Math.min(1440, ...starts.filter(s => s >= clock), upcoming ? offsetOfMinute(upcoming.start, cut) : Infinity) - clock;
  const queue = arrange(rows, { date, wall, now, cut, free, pins, order: prefs.order, batch, active: view.timer?.slot_id });
  const query = search?.trim().toLowerCase() ?? '';
  const filtering = !selecting && (spare != null || filter !== 'all' || !!query);
  const match = (r: typeof rows[number]) => (spare == null || pending(r.item) && !r.slot.start_time && !!r.slot.minutes && r.slot.minutes<=spare) && (filter === 'all' || pending(r.item) && matches(r, filter,wall)) && r.title.toLowerCase().includes(query);
  const found = rows.filter(match);
  const timedFound = blocks.filter(match);
  const closed = rows.filter(r => !pending(r.item));
  const done = closed.filter(r => closedGroup(r.item?.bucket) === 'done');
  const decided = closed.filter(r => closedGroup(r.item?.bucket) === 'decided');
  const recommend = today && (queue.sorted.length > 3 || pins.length > 0 || queue.picks.some(r =>
    r.slot.priority && r.slot.priority !== 'normal' || r.age >= 3 || r.misses >= 2 || r.due && r.due <= wall));
  const waiting = recommend ? queue.rest : queue.sorted;
  const visible = recommend && !expanded ? queue.visible : waiting;
  const hidden = waiting.length - (recommend ? queue.visible.length : waiting.length);

  function clear() { setSpare(null);setFilter('all'); setSearch(null); }
  useEffect(() => { if (selecting) clear(); }, [selecting]);
  // 从通知或报告跳转时，先让对应的行可见，再交还焦点。
  useEffect(() => {
    if (!jump && !focus) return;
    const block = jump && view.blocks.find(b => b.slot?.id === jump);
    if (block) onBlock(block);
    else {
      clear();
      const row = list.find(r => r.slot.id === jump);
      if (row) { setExpanded(true); if (!pending(row.item)) { if (closedGroup(row.item?.bucket) === 'done') setHistory(true); else setJudged(true); } }
      setTarget(row ? 'plan-' + row.slot.id : 'today-focus');
    }
    const params = routeQuery(window.location.hash);
    params.delete('plan'); params.delete('focus');
    replaceRouteQuery('#/today', params);
  }, [jump, focus]);
  useEffect(() => {
    if (!target) return;
    const el = document.getElementById(target);
    el?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: 'center' });
    setTarget('');
  }, [target]);

  function save(next: Preferences) {
    latest.current = next;
    setPrefs(next);
    try { localStorage.setItem(KEY, JSON.stringify(next)); } catch { /* 本次仍生效 */ }
  }
  function reorder(key: 'pins' | 'order', id: string, next: string[], message: string) {
    const before = prefs[key], revision = Symbol(), op = key + id;
    revisions.current.set(op, revision);
    save({ ...prefs, [key]: next });
    toast(message, { label: '撤销', run: () => {
      if (revisions.current.get(op) !== revision) return;
      const current = latest.current;
      const restored = restorePosition(current[key], before, id);
      if (key === 'pins' && restored.length > 3) { toast('请先取消其他置顶'); return; }
      save({ ...current, [key]: restored });
    } });
  }
  function pin(row: ListRow) {
    const id = row.slot.id;
    const remove = pins.includes(id);
    if (!remove && pins.length >= 3) { toast('最多置顶 3 件，请先取消一件'); return; }
    reorder('pins', id, remove ? pins.filter(s => s !== id) : [...pins, id], remove ? '已取消置顶' : '已置顶');
  }
  function move(row: ListRow) {
    reorder('order', row.slot.id, [row.slot.id, ...prefs.order.filter(s => ids.has(s) && s !== row.slot.id)], '已调整同级顺序');
  }
  const track = (items: ListRow[], editable = false) => <ListTrack rows={items} date={date} wall={wall} settled={settled}
    active={view.timer?.slot_id} misses={misses} ages={ages} pins={today ? pins : []} onPromote={onPromote} onPin={today && editable ? pin : undefined}
    onMove={today && editable ? move : undefined} />;
  const remaining = visible.filter(r => !r.slot.start_time);
  const anchored = visible.filter(r => r.slot.start_time);
  function jumpTo(id: string) {
    const section = document.getElementById(id);
    section?.focus({ preventScroll: true });
    section?.scrollIntoView({ block: 'start' });
  }
  const main = !list.length ? null : <div id="today-list" tabIndex={-1} className="queue-stack" key="list">
    {recommend && queue.picks.length > 0 && <Section title="现在值得做" icon={ListTodo} right={queue.canRotate &&
      <button className="btn btn--sm btn--text" onClick={() => setBatch(b => b + 1)}><Shuffle size={14} />换一批</button>}>
      {track(queue.picks, true)}
    </Section>}
    {anchored.length > 0 && <Section title="只定了开始时间" icon={Clock}>{track(anchored, true)}</Section>}
    {remaining.length > 0 && <Section title={recommend && queue.picks.length ? '其他随时可做' : '随时可做'}>{track(remaining, true)}</Section>}
    {hidden > 0 && <button className="btn btn--sm btn--quiet" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? '收起清单' : '查看其余 ' + hidden + ' 件待办'}</button>}
    {decided.length > 0 && <details className="queue-history" open={judged} onToggle={e => setJudged(e.currentTarget.open)}>
      <summary>已判定 · {decided.length} 件</summary>{track(decided)}
    </details>}
    {done.length > 0 && <details className="queue-history" open={history} onToggle={e => setHistory(e.currentTarget.open)}>
      <summary>{done.length === view.metrics.item_done_cnt ? '已完成' : '清单已完成'} · {done.length} 件</summary>{track(done)}
    </details>}
  </div>;
  const agenda = <div key="agenda" id="today-agenda" tabIndex={-1} className="queue-stack">{children}</div>;
  return <div className="queue-stack" id="today-focus" data-axis={timeline || undefined} tabIndex={-1}>
    {view.is_today && !selecting && <div className="queue-tools row wrap">
      <button className="queue-link" aria-expanded={week} onClick={()=>setWeek(!week)}>{week?'收起七天':'未来七天'}</button>
      {today && rows.some(r=>pending(r.item) && !r.slot.start_time && r.slot.minutes) &&
        <button className="queue-link" aria-expanded={showSpare} onClick={()=>{setShowSpare(!showSpare);setSpare(null);}}>现在有空{spare ? ' · '+spare+' 分' : ''}</button>}
      {today && showSpare && <div className="row wrap">
        {[5,15,30,60].map(n=><button key={n} className="queue-link" aria-pressed={spare===n} onClick={()=>{clear();setSpare(n===spare?null:n);}}>{spare===n?'✓ ':''}{n} 分</button>)}
      </div>}
    </div>}
    {week && !selecting && <Suspense fallback={<p className="meta">正在查看排期…</p>}><Week start={date}/></Suspense>}
    {(today && (all.length > 0 || !!upcoming) || filtering) && <div className="queue-summary surface">
      <div className="row spread wrap">
        <strong>待做 {open.length} 件</strong>
        <span className="meta grow">已完成 {view.metrics.item_done_cnt} 件</span>
        {!filtering && list.length > 0 && <button className="queue-link" onClick={() => jumpTo(timeline ? 'today-list' : 'today-agenda')}>
          {timeline ? '看清单' : '看日程'}</button>}
        <button className="queue-link" aria-expanded={search !== null}
          onClick={() => setSearch(search === null ? '' : null)}><Search size={15} />{search === null ? '搜索' : '关闭'}</button>
      </div>
      {search !== null && <input autoFocus className="input" type="search" placeholder="搜索今天的计划，含已完成" aria-label="搜索今天的计划"
        value={search} onChange={e => setSearch(e.target.value)} />}
      {!selecting && open.length > 0 && <div className="queue-chips" role="group" aria-label="筛选待办">
        {(Object.keys(labels) as Filter[]).map(k => {
          const count = open.filter(r => matches(r, k,wall)).length;
          if (k !== 'all' && !count && k !== filter) return null;
          return <button key={k} aria-pressed={k === filter} onClick={() => setFilter(k === filter ? 'all' : k)}>
            {k === 'all' ? '全部' : labels[k] + ' ' + count}</button>;
        })}
      </div>}
      {!filtering && recommend && (['must','due'] as const).map(k=>{
        const n = open.filter(r=>!queue.picks.some(x=>x.slot.id===r.slot.id) && matches(r,k,wall)).length;
        return n>0 && <button key={k} className="queue-link" onClick={()=>setFilter(k)}>另有 {n} 件{labels[k]} ›</button>;
      })}
      {due > 0 && !filtering && <button className="queue-next warn-line" onClick={() => jumpTo('today-deadlines')}>
        <span className="grow">{due} 件今天到期或已逾期，尚未排进今天</span><ArrowRight size={14} />
      </button>}
      {error && <p className="meta">暂时读不到顺延历史。</p>}
      {upcoming && !filtering && !timeline && <button className="queue-next" aria-label={'下一项 ' + toHM(upcoming.start) + ' ' + upcoming.title} onClick={() => {
        if (upcoming.block) onBlock(upcoming.block);
        else if (upcoming.slot) { setExpanded(true); setTarget('plan-' + upcoming.slot.id); }
      }}>
        <Clock size={14} />下一项 {toHM(upcoming.start)}
        <span className="grow">{offsetOfMinute(upcoming.start, cut) === clock ? '现在开始' : '还有 ' + formatDuration(offsetOfMinute(upcoming.start, cut) - clock)}</span>
        <PriorityMark priority={upcoming.slot?.priority} /><ArrowRight size={14} />
      </button>}
    </div>}
    {filtering ? <Section title={'找到 ' + (found.length + timedFound.length) + ' 件'} right={<button className="btn btn--sm btn--text" onClick={clear}>返回全部</button>}>
      {track(queue.sorted.filter(match), true)}
      {timedFound.map(r => <button className="queue-match card" key={r.slot.id} onClick={() => onBlock(r.block)}>
        <span className="meta num">{r.slot.start_time}–{r.slot.end_time}</span>
        <strong className="task-title">{r.title}</strong><ArrowRight size={15} /></button>)}
      {track(closed.filter(match))}
      {query && <a className="btn" href={'#/tasks?q='+encodeURIComponent(search!.trim())}>搜索全部事务 ›</a>}
      {!found.length && !timedFound.length && <p className="meta">{spare?'没有符合时长的随时待办，未估时事项不参与筛选。':'没有匹配的计划，试试其他关键词或清除筛选。'}</p>}
    </Section> : timeline ? [agenda, main] : [main, agenda]}
  </div>;
}
