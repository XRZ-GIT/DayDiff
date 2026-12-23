/**
 * 设置页（PRD §5.6 + design §5）：阈值、提醒开关、探测器、数据搬运。
 * 所有默认值都来自代码里那一张表（DEFAULT_SETTINGS / REMINDER_RULES），
 * 页面只负责把它们摊开，绝不另写一份数字（否则改一处就会分叉）。
 */
import { exportFile } from '../ui/exportFile';
import { useEffect, useRef, useState } from 'react';
import { invalidate, onForeground, runAction, useLive } from '../ui/live';
import { all, count, settingGet, settingSet } from '../db/db';
import { DEFAULT_SETTINGS } from '../db/db';
import { ensureReminders, reminderSettings, silenceReminder, wakeReminder } from '../db/notify';
import { listDetectors, setDetectorEnabled, silentFor, wakeDetector } from '../db/insight';
import { REMINDER_RULES } from '../core/reminder';
import { backupFilename, buildCsv, buildFeedIcs, buildSnapshot, parseSnapshot, readRecoverySnapshot, restoreSnapshot, type Snapshot } from '../db/portable';
import { addDays } from '../core/date';
import { primeCutHour, todayLedger } from '../db/day';
import { retireTemplate } from '../db/routine';

import { TEMPLATES } from '../core/templates';
import { TemplatePicker } from '../ui/TemplatePicker';
import { Bell, ChevronRight, Database, Moon, Palette, Sparkles } from 'lucide-react';
import { LlmPanel } from '../ui/LlmPanel';
import { askNotify, notifyState, primeAlarms } from '../ui/alarm';
import { isAndroid, loadNotifications, nativeAsk, nativeCheck } from '../core/native';
import { MUST_NOTIFY_SETTING } from '../core/mustNotify';
import { Section, Skeleton } from '../ui/bits';
import { Sheet } from '../ui/sheet';
import { toast } from '../ui/toast';
import { todayISO } from '../core/date';
import { resetToExamples } from '../db/reset';
import { installKb } from '../kb/loader';
import { resetIndexCache } from '../kb/query';

const KEY = 'daydiff.theme';

/** 模板 id → 人话名字（设置页只报"现在铺的是哪份底图"，别再发明第二套称呼） */
const TPL_LABELS: Record<string, string> = Object.fromEntries(TEMPLATES.map(t => [t.id, t.label]));

/** 与 core/detect.ts 的 verdict 一一对应，这里只是把人话名字给设置页 */
const DET_LABEL: Record<string, string> = {
  S0: '这一周的总览', S1: '哪一类事总在欠', S2: '排了却没做成', S3: '稳定做成的事', S4: '估时准不准', S5: '记录在滑坡',
};

/** 一级只给分组，操作在二级里（手机 app 的常规层次） */
const GROUPS = [
  { key: 'look', title: '外观', icon: Palette, hint: '白昼 / 夜账本' },
  { key: 'day', title: '一天怎么算', icon: Moon, hint: '账本换日 · 每周起始日 · 单双周' },
  { key: 'nudge', title: '提醒与发现', icon: Bell, hint: '一天几条、会说哪几类' },
  { key: 'llm', title: '大模型', icon: Sparkles, hint: '按需建议 · 默认关闭' },
  { key: 'data', title: '数据与备份', icon: Database, hint: '导出 · 导入 · 清空' },
];

/** A1：拿系统通知权限。静态托管没有推送服务端，所以只承诺「开着页面时会提醒」 */
function NotifyRow() {
  const [p, setP] = useState(notifyState());
  return (
    <div className="form-row">
      <span>上课前、睡前用系统通知提醒</span>
      <span className="row gap8">
        <span className="meta">{p === 'granted' ? '已允许' : p === 'denied' ? '被拒绝（浏览器设置里可改）' : p === 'unsupported' ? '这台设备不支持' : '未授权'}</span>
        {p !== 'granted' && (
          <button className="btn btn--sm" type="button" onClick={async () => { setP(await askNotify()); void primeAlarms(); }}>允许通知</button>
        )}
      </span>
    </div>
  );
}

function MustNotifySettings() {
  const { data: enabled } = useLive(async () => (await settingGet(MUST_NOTIFY_SETTING)) === '1', [], false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [exact, setExact] = useState<boolean | null>(null);
  useEffect(() => {
    if (!enabled || !isAndroid()) return;
    let active = true;
    const refresh = async () => {
      if (document.hidden) return;
      try {
        const permission = await (await loadNotifications()).checkExactNotificationSetting();
        if (active) setExact(permission.exact_alarm === 'granted');
      } catch { if (active) setExact(null); }
    };
    void refresh();
    const unsubscribe = onForeground(refresh);
    return () => {
      active = false;
      unsubscribe();
    };
  }, [enabled]);
  if (!isAndroid()) return <p className="meta">必须做、截止和跟进的后台通知可在 Android App 中开启。</p>;

  async function toggle() {
    setBusy(true);
    setStatus('');
    try {
      if (!enabled && await nativeCheck() !== 'granted' && await nativeAsk() !== 'granted') {
        setStatus('请在 Android 的应用通知设置中允许 DayDiff 通知。');
        return;
      }
      await settingSet(MUST_NOTIFY_SETTING, enabled ? '0' : '1');
      invalidate();
      const { syncMustNotifications } = await import('../ui/mustNotify');
      await syncMustNotifications();
    } catch {
      setStatus('没能同步系统通知，请确认权限后重试。');
    } finally {
      setBusy(false);
    }
  }

  return <div className="col gap8">
    <div className="form-row">
      <span>必须做、截止与跟进通知</span>
      <button className="btn btn--sm" type="button" aria-pressed={enabled} disabled={busy} onClick={() => void toggle()}>
        {enabled ? '关闭定时通知' : '开启定时通知'}
      </button>
    </div>
    <p className="meta">默认提前 15 分钟，未定时间的事在 16:30 合并提醒。错过默认提醒时间时，尚未开始的必做事项会尽快补提醒。点通知可打开事项或延后 30 分钟。</p>
    {enabled && <div className="form-row">
      <span className="meta">{exact ? '已允许精准提醒' : exact === false ? '普通提醒可能延迟' : '暂未确认精准提醒权限'}</span>
      {exact === false && <button type="button" className="btn btn--sm" onClick={async () => {
        try {
          const result = await (await loadNotifications()).changeExactNotificationSetting();
          setExact(result.exact_alarm === 'granted');
          const { syncMustNotifications } = await import('../ui/mustNotify');
          await syncMustNotifications();
        } catch { setStatus('请在系统的「闹钟和提醒」中允许 DayDiff。'); }
      }}>允许精准提醒</button>}
    </div>}
    {status && <p className="meta warn-line" role="status">{status}</p>}
  </div>;
}

function applyTheme(mode: string) {
  window.dispatchEvent(new CustomEvent('daydiff:theme', { detail: mode }));
}

export function SettingsPage() {
  const [theme, setTheme] = useState(() => { try { return localStorage.getItem(KEY) ?? 'auto'; } catch { return 'auto'; } });
  const [restore, setRestore] = useState<{ snapshot: Snapshot; source: string } | null>(null);
  const [restoreError, setRestoreError] = useState('');
  const [restoring, setRestoring] = useState(false);
  const [tplOpen, setTplOpen] = useState(false);
  const [confirmWipe, setConfirmWipe] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [resetError, setResetError] = useState('');
  const [endTerm, setEndTerm] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const { data: s } = useLive(async () => ({
    day_cut_hour: await settingGet('day_cut_hour'),
    week_starts_on_monday: await settingGet('week_starts_on_monday'),
    anchor_date: await settingGet('anchor_date'),
    plan_capacity_per_day: await settingGet('plan_capacity_per_day'),
    active_template: await settingGet('active_template'),
  }), [], {} as Record<string, string | null>);
  const { data: rem } = useLive(() => reminderSettings(), [], null);
  const { data: rules } = useLive(async () => { await ensureReminders(); return all('reminder'); }, [], []);
  const { data: dets } = useLive(async () => ({ rows: await listDetectors(), silent: await silentFor(todayISO()) }), [], null);
  const { data: stat } = useLive(async () => ({
    routines: await count('routine'), tasks: await count('task'), logs: await count('log_entry'),
    slots: await count('plan_slot'), insights: await count('insight'),
    constraints: await count('long_constraint'), constraintEvents: await count('constraint_event'),
  }), [], null);
  const { data: recovery } = useLive(readRecoverySnapshot, [], null);

  async function confirmRestore() {
    if (!restore || restoring) return;
    setRestoring(true);
    setRestoreError('');
    try {
      await runAction(async () => {
        await restoreSnapshot(restore.snapshot, undefined, true);
        await primeCutHour();
      });
      setRestore(null);
      toast('已恢复账本，恢复前的数据已保留');
    } catch {
      setRestoreError('这份备份恢复失败，本机账本仍可使用。请检查备份或设备存储空间。');
    } finally {
      setRestoring(false);
    }
  }

  async function resetData() {
    if (resetting) return;
    setResetting(true);
    setResetError('');
    try {
      await runAction(async () => {
        await resetToExamples();
        await primeCutHour();
      });
      setConfirmWipe(false);
      toast('已恢复示例，原账本可在「数据与备份」找回');
      void installKb().then(() => { resetIndexCache(); invalidate(); })
        .catch(() => toast('词典稍后可通过刷新重新加载'));
    } catch {
      setResetError('重置未完成，原账本仍可使用。请再试一次。');
    } finally {
      setResetting(false);
    }
  }

  const set = (k: string, v: string) => runAction(async () => {
    await settingSet(k, v);
    if (k === 'day_cut_hour') await primeCutHour();
  });
  const sub = new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('s') ?? '';
  const g = GROUPS.find(x => x.key === sub);

  return (
    <div className={'page settings-page' + (g ? ' settings-page--detail' : '')}>
      <header className="page__head">
        <div>
          <h1 className="page-title">{g ? g.title : '设置'}</h1>
          <p className="meta">{g ? g.hint : '即刻生效，只存本机。'}</p>
        </div>
        {g && <a className="btn btn--sm btn--quiet" href="#/settings">‹ 返回</a>}
      </header>

      {!sub && (
        <ul className="setnav">
          {GROUPS.map(x => (
            <li key={x.key}>
              <a className="setnav__row" href={'#/settings?s=' + x.key}>
                <span className="icon-tile"><x.icon size={19} aria-hidden="true" /></span>
                <span className="setnav__text">
                  <strong>{x.title}</strong>
                  <small className="meta">{x.hint}</small>
                </span>
                <ChevronRight size={18} className="setnav__arrow" aria-hidden="true" />
              </a>
            </li>
          ))}
        </ul>
      )}

      <Section title="通知" icon={Bell} hidden={sub !== 'nudge'}>
        {sub === 'nudge' && <MustNotifySettings />}
        <NotifyRow />
        {!isAndroid() && <p className="meta">也可以导出 .ics 到系统日历，由系统日历按提前量提醒。</p>}
      </Section>

      <Section title="外观" icon={Palette} hidden={sub !== 'look'}>
        <div className="form-row">
          <span>配色</span>
          <span className="seg">
            {['auto', 'light', 'dark'].map(v => (
              <button key={v} aria-pressed={theme === v} onClick={() => { setTheme(v); applyTheme(v); }}>{v === 'auto' ? '跟随系统' : v === 'light' ? '白昼' : '夜账本'}</button>
            ))}
          </span>
        </div>
      </Section>

      <Section title="一天怎么算" icon={Moon} hidden={sub !== 'day'}>
        <label className="form-row">
          <span>学期起始日（单双周从这天数）</span>
          <input className="input num" type="date" value={s.anchor_date ?? ''}
            onChange={e => { if (e.target.value) void set('anchor_date', e.target.value); }} />
        </label>
        <NumRow label="日切时刻：凌晨几点前算前一天" value={s.day_cut_hour ?? DEFAULT_SETTINGS.day_cut_hour} min={0} max={12} onSet={v => set('day_cut_hour', v)} />
        <NumRow label="每天计划上限（分钟）" value={s.plan_capacity_per_day ?? DEFAULT_SETTINGS.plan_capacity_per_day} min={30} max={960} step={30} onSet={v => set('plan_capacity_per_day', v)} />
        <div className="form-row">
          <span>周起始</span>
          <span className="seg">
            {['1', '0'].map(v => (
              <button key={v} aria-pressed={(s.week_starts_on_monday ?? '1') === v} onClick={() => set('week_starts_on_monday', v)}>{v === '1' ? '周一' : '周日'}</button>
            ))}
          </span>
        </div>
        <div className="form-row">
          <span>第 1 周从哪天开始</span>
          <input className="input num" type="date" value={s.anchor_date ?? ''} onChange={e => void set('anchor_date', e.target.value)} />
        </div>
        <p className="meta">哪一周算单周，从这里数。</p>
        <div className="form-row">
          <span>固定日程模板</span>
          <span className="row gap8">
            <span className="meta">{TPL_LABELS[s.active_template ?? ''] ?? '没铺（自己录）'}</span>
            <button className="btn btn--sm" type="button" onClick={() => setTplOpen(true)}>铺一份 / 换</button>
          </span>
        </div>
      </Section>

      <Section title="提醒" icon={Bell} hidden={sub !== 'nudge'} right={<span className="meta">一天最多 {rem?.daily_cap ?? 8} 条，同一条事务的多个理由会合并</span>}>
        {!rules.length ? <Skeleton rows={3} /> : rules.map(r => (
          <div className="form-row" key={r.id}>
            <div className="col gap0">
              <span>{REMINDER_RULES[r.kind]?.label ?? r.kind}</span>
              <span className="meta">{r.lead_min != null ? '提前 ' + r.lead_min + ' 分钟（上课、开会这类提早更多）' : REMINDER_RULES[r.kind]?.at ? '定点 ' + REMINDER_RULES[r.kind]?.at : '事件发生时'}</span>
            </div>
            <Switch on={r.enabled === 1} onToggle={async () => {
              await runAction(() => (r.enabled ? silenceReminder(r.kind) : wakeReminder(r.kind)));
              invalidate();
            }} />
          </div>
        ))}
        {rem && (
          <>
            <NumRow label="日常开始前提醒（分钟）" value={String(rem.before_min)} min={0} max={120} onSet={v => set('remind_before_min', v)} />
            <NumRow label="计划开始后几分钟算迟到" value={String(rem.start_late_min)} min={0} max={30} onSet={v => set('remind_start_late_min', v)} />
            <NumRow label="顺延几次才开始催" value={String(rem.shift_nag)} min={1} max={10} onSet={v => set('remind_shift_nag', v)} />
            <NumRow label="模糊事压几天算积压" value={String(rem.vague_days)} min={1} max={60} onSet={v => set('remind_vague_days', v)} />
            <NumRow label="每天最多几条提醒" value={String(rem.daily_cap)} min={1} max={20} onSet={v => set('remind_daily_cap', v)} />
            <div className="form-row">
              <span>日终结账时刻</span>
              <input className="input num" type="time" value={rem.day_close_at} onChange={e => void set('remind_day_close_at', e.target.value)} />
            </div>
            <div className="form-row">
              <span>周报生成时刻</span>
              <input className="input num" type="time" value={rem.week_report_at} onChange={e => void set('remind_week_report_at', e.target.value)} />
            </div>
          </>
        )}
      </Section>

      <Section title="报告里会说哪几类" icon={Sparkles} hidden={sub !== 'nudge'} right={<span className="meta">不想看就关掉。</span>}>
        {!dets ? <Skeleton rows={3} /> : dets.rows.map(d => (
          <div className="form-row" key={d.id}>
            <div className="col gap0">
              <span>{DET_LABEL[d.id] ?? '这一类'}</span>
              <span className="meta">{d.silenced_until && d.silenced_until >= todayISO() ? '先按住到 ' + d.silenced_until : '会说'}</span>
            </div>
            <div className="row gap8">
              {d.silenced_until && <button className="btn btn--sm btn--quiet" onClick={async () => { await runAction(() => wakeDetector(d.id)); invalidate(); }}>重新提</button>}
              <Switch on={d.enabled === 1} onToggle={async () => { await runAction(() => setDetectorEnabled(d.id, d.enabled ? 0 : 1)); invalidate(); }} />
            </div>
          </div>
        ))}
      </Section>

      <Section title="大模型" icon={Sparkles} hidden={sub !== 'llm'}><LlmPanel /></Section>

      <Section title="数据" icon={Database} hidden={sub !== 'data'} right={<span className="meta num">{stat ? stat.routines + ' 日常 · ' + stat.tasks + ' 事务 · ' + stat.slots + ' 计划 · ' + stat.logs + ' 实录' : ''}</span>}>
        {!!stat?.constraints && <p className="meta num">长期约束 {stat.constraints} 条 · 记录 {stat.constraintEvents} 次</p>}
        <p className="meta">恢复前可核对内容，当前账本会自动保留一份。模型密钥需要在恢复后重新填写。</p>
        <div className="row wrap gap8">
          <button className="btn" onClick={async () => {
            await exportFile(backupFilename(todayISO()), 'application/json', async () => JSON.stringify(await buildSnapshot()));
          }}>导出快照</button>
          <button className="btn" onClick={() => fileRef.current?.click()}>导入快照</button>
          {recovery && <button className="btn" onClick={() => {
            setRestoreError('');
            setRestore({ snapshot: recovery, source: '上次恢复前的本机账本' });
          }}>找回上次覆盖前的账本</button>}
          <button className="btn" onClick={async () => {
            const from = addDays(todayLedger(), -29);
            await exportFile('daydiff.csv', 'text/csv;charset=utf-8', async () => '\ufeff' + await buildCsv(from, todayLedger()));
          }}>导出 CSV</button>
          {s.active_template ? (endTerm ? (
            <>
              <button className="btn btn--danger" onClick={async () => {
                const n = await runAction(() => retireTemplate(s.active_template as string));
                setEndTerm(false);
                invalidate();
                toast('学期已结束，已收起 ' + n + ' 条固定日程');
              }}>确认结束</button>
              <button className="btn btn--quiet" onClick={() => setEndTerm(false)}>再想想</button>
            </>
          ) : (
            <button className="btn" onClick={() => setEndTerm(true)}>这学期结束</button>
          )) : null}
          <button className="btn" onClick={async () => {
            await exportFile('daydiff-' + todayLedger() + '.ics', 'text/calendar', () => buildFeedIcs(30));
          }}>导出 .ics</button>
          <button className="btn btn--danger" type="button" onClick={() => {
            setResetError('');
            setConfirmWipe(true);
          }}>清空并恢复示例</button>
        </div>
        <input ref={fileRef} type="file" accept="application/json,.json" className="visually-hidden" onChange={async e => {
          const f = e.target.files?.[0];
          e.target.value = '';
          if (!f) return;
          try {
            setRestoreError('');
            setRestore({ snapshot: parseSnapshot(await f.text()), source: f.name });
          } catch (err) {
            setRestoreError((err as Error).message);
          }
        }} />
      </Section>

      <Sheet open={sub === 'data' && confirmWipe} title="清空本机数据？" dismissible={!resetting}
        onClose={() => setConfirmWipe(false)} footer={<>
          <button className="btn" type="button" disabled={resetting} onClick={() => setConfirmWipe(false)}>取消</button>
          <button className="btn btn--danger" type="button" disabled={resetting} onClick={() => void resetData()}>
            {resetting ? '正在恢复示例…' : '确认清空并恢复示例'}</button>
        </>}>
        <p>当前账本和应用设置会被初始示例替换，当前主题会保留。会自动保留覆盖前的账本，可在「数据与备份」找回。仅保留最近一次覆盖前的快照，模型密钥需重新填写。</p>
        {resetError && <p className="warn-line" role="alert">{resetError}</p>}
      </Sheet>
      <Sheet open={sub === 'data' && (!!restore || !!restoreError)} title={restore ? '核对备份内容' : '导入失败'}
        dismissible={!restoring}
        onClose={() => { if (!restoring) { setRestore(null); setRestoreError(''); } }}
        footer={restore && <button className="btn btn--primary" disabled={restoring} onClick={() => void confirmRestore()}>
          {restoring ? '正在恢复…' : '确认覆盖并恢复'}
        </button>}>
        {restore && <>
          <p className="task-title">{restore.source}</p>
          <p className="meta">{restore.snapshot.exported_at
            ? '备份时间 ' + new Date(restore.snapshot.exported_at).toLocaleString('zh-CN') : '这份备份没有记录导出时间'}</p>
          <ul className="list">
            <li>日常 {restore.snapshot.counts.routine ?? 0} 条</li>
            <li>计划 {restore.snapshot.counts.plan_slot ?? 0} 件</li>
            <li>实录 {restore.snapshot.counts.log_entry ?? 0} 笔</li>
            <li>长期约束 {restore.snapshot.counts.long_constraint ?? 0} 条 · 记录 {restore.snapshot.counts.constraint_event ?? 0} 次</li>
          </ul>
          <p>恢复会替换本机账本。恢复前的数据之后可在「数据与备份」中找回。</p>
        </>}
        {restoreError && <p className="warn-line" role="alert">{restoreError}</p>}
      </Sheet>
      <TemplatePicker open={tplOpen} onClose={() => setTplOpen(false)} />
    </div>
  );
}

function Switch({ on, onToggle }: { on: boolean; onToggle: () => void }) {
  return <button className={'switch' + (on ? ' switch--on' : '')} role="switch" aria-checked={on} onClick={onToggle}><i /></button>;
}

function NumRow({ label, value, min, max, step = 1, onSet }: { label: string; value: string; min: number; max: number; step?: number; onSet: (v: string) => void | Promise<void> }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return (
    <div className="form-row">
      <span>{label}</span>
      <input
        className="input num" type="number" min={min} max={max} step={step} value={v}
        onChange={e => setV(e.target.value)}
        onBlur={() => {
          const n = Number(v);
          if (!Number.isFinite(n)) { setV(value); return; }
          const clamped = String(Math.max(min, Math.min(max, Math.round(n))));
          setV(clamped);
          void onSet(clamped);
        }}
      />
    </div>
  );
}
