/**
 * 底图模板导入（design §5；11-24 由原「先选你是谁」那层改出来的）。
 * 用户明确说了不应该定义人群，所以这里只剩一件事：**要不要先铺一份每周固定占用的底图**。
 * 铺了也不锁死：换模板只把上一批收起来（A9），自己录的从来不动。
 */
import { useState } from 'react';
import { LayoutGrid } from 'lucide-react';
import { TEMPLATES, type ScenarioTemplate } from '../core/templates';
import { applyTemplate, retireTemplate } from '../db/routine';
import { all, del, put, settingGet, settingSet } from '../db/db';
import { localISODate, todayISO, weekStart } from '../core/date';
import { Sheet } from './sheet';
import { invalidate, runAction, useLive } from './live';
import { undoable } from './toast';

export interface TemplatePickerProps {
  open: boolean;
  onClose: () => void;
}

export function TemplatePicker({ open, onClose }: TemplatePickerProps) {
  const [tpl, setTpl] = useState<ScenarioTemplate | null>(TEMPLATES[0]);
  const [anchor, setAnchor] = useState(weekStart(localISODate()));
  const [busy, setBusy] = useState(false);
  // 「铺没铺」以还活着的行为准：设置里那个值是铺的那一刻写的，撤干净之后会留在原地骗人
  const { data: laid } = useLive(async () => {
    if (!open) return [] as string[];
    const rows = await all('routine');
    return [...new Set(rows.filter(r => !r.archived_at && r.preset_id).map(r => r.preset_id as string))];
  }, [open], [] as string[]);

  async function apply() {
    if (!tpl) { onClose(); return; }
    setBusy(true);
    try {
      const mineBefore = (await all('routine')).filter(r => r.preset_id === tpl.id);
      const tplWas = await settingGet('active_template');
      const res = await runAction(() => applyTemplate(tpl, anchor));
      invalidate();
      await undoable(
        res.added.length
          ? '已添加 ' + res.added.length + ' 条固定日程' + (res.skipped.length ? '，已存在 ' + res.skipped.length + ' 条' : '')
          : '这份模板已经添加过',
        async () => {
          // 撤销＝回到按下去之前：新写进去的行删掉，动过的行原样放回，「铺的是哪份」也跟着回
          const now = await all('routine');
          for (const r of now) if (r.preset_id === tpl.id && !mineBefore.some(m => m.id === r.id)) await del('routine', r.id);
          for (const r of mineBefore) await put('routine', r);
          if (tplWas) await settingSet('active_template', tplWas);
          else await del('setting', 'active_template');
        });
      onClose();
    } finally {
      setBusy(false);
    }
  }

  async function retire(tplId: string) {
    setBusy(true);
    try {
      const hit = (await all('routine')).filter(r => r.preset_id === tplId && !r.archived_at);
      const n = await runAction(() => retireTemplate(tplId));
      invalidate();
      await undoable(n ? '已收起 ' + n + ' 条模板日程' : '这份模板没有进行中的日程',
        async () => { for (const r of hit) await put('routine', r); });
      onClose();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet
      open={open}
      title="使用固定日程模板"
      onClose={onClose}
      footer={(
        <div className="row gap8">
          <button className="btn btn--primary" type="button" disabled={busy} onClick={() => void apply()}>
            <LayoutGrid size={14} aria-hidden="true" />{tpl ? '添加 ' + tpl.routines.length + ' 条' : '返回'}
          </button>
          {tpl && laid.includes(tpl.id) && (
            <button className="btn btn--quiet" type="button" disabled={busy} onClick={() => void retire(tpl.id)}>撤掉 {tpl.label}</button>
          )}
        </div>
      )}
    >
      <div className="col">
        <div className="preset__grid">
          {TEMPLATES.map(t => (
            <button key={t.id} type="button" className="preset__opt" aria-pressed={tpl?.id === t.id} onClick={() => setTpl(t)}>
              <span>{t.label}</span>
              <span className="meta">{t.routines.length} 条周期日常{laid.includes(t.id) ? '　已铺' : ''}</span>
            </button>
          ))}
          <button type="button" className="preset__opt" aria-pressed={tpl === null} onClick={() => setTpl(null)}>
            <span>手动录入</span>
            <span className="meta">返回日常，逐条添加</span>
          </button>
        </div>
        {tpl && <p className="preset__note meta">{tpl.hint}</p>}
        {tpl && <label className="form-row" htmlFor="anchor">
          <span>{tpl.anchor_label ?? '从哪天开始'}</span>
          <input id="anchor" className="input field--num num" type="date" value={anchor} onChange={e => setAnchor(e.target.value || todayISO())} />
        </label>}
      </div>
    </Sheet>
  );
}
