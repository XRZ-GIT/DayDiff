import { useEffect, useState } from 'react';
import { clearLlmTrace, getModelSettings, MODEL_CATEGORIES, PROVIDERS, saveLlm, testModelConnection } from '../db/llm';
import { runAction } from './live';

const EMPTY_FORM = { providerId: '', model: '', url: '', key: '', budget: '1' };
type Saved = Awaited<ReturnType<typeof getModelSettings>>;

export function LlmPanel() {
  const [form, setForm] = useState(EMPTY_FORM);
  const [saved, setSaved] = useState<Saved | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    void getModelSettings().then(config => {
      if (!active) return;
      setSaved(config);
      setForm({ providerId: config.providerId, model: config.model, url: config.url, key: config.key, budget: String(config.budget) });
    }).catch(() => { if (active) setMessage('这次没读到本机设置，请重开设置页。'); });
    return () => { active = false; };
  }, []);

  const change = (patch: Partial<typeof EMPTY_FORM>) => {
    setForm(current => ({ ...current, ...patch }));
    setMessage('');
  };
  const endpointHost = saved?.url ? new URL(saved.url).host : '';
  const canTest = !!saved?.url && saved.spent < saved.budget;

  async function update(action: () => Promise<string>) {
    setBusy(true);
    try {
      setMessage(await action());
      setSaved(await getModelSettings());
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '这次操作没成功，请再试一次。');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="col gap8 llm-scope">
      <p className="meta">模型可建议时段、分类、关联和同类归并，也能协助报告复盘、识别查询条件、整理周报草稿和编排每周生活故事。</p>
      <p className="meta">本机负责日期、时长、统计和结账。主动请求时，各入口会说明发送内容。采用建议由你确认。</p>
      <label className="field">
        <span className="field__label">建议服务</span>
        <select className="input" value={form.providerId} disabled={busy || !saved} onChange={e => {
          const provider = PROVIDERS.find(p => p.id === e.target.value);
          change({ providerId: e.target.value, model: provider?.model ?? '', url: provider?.url ?? '', key: '' });
        }}>
          <option value="">关闭（默认）</option>
          {PROVIDERS.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}
          <option value="custom">自定义标签接口</option>
        </select>
      </label>

      {form.providerId && <>
        {form.providerId !== 'custom' && <label className="field">
          <span className="field__label">模型名</span>
          <input className="input" value={form.model} disabled={busy} onChange={e => change({ model: e.target.value })} />
        </label>}
        <label className="field">
          <span className="field__label">接口地址</span>
          <input className="input" value={form.url} disabled={busy} onChange={e => change({ url: e.target.value })} />
        </label>
        <label className="field">
          <span className="field__label">密钥（本机保存）</span>
          <input className="input" type="password" autoComplete="off" value={form.key} disabled={busy} onChange={e => change({ key: e.target.value })} />
        </label>
        <label className="field field--sm">
          <span className="field__label">估算费用上限（元）</span>
          <input className="input num" inputMode="decimal" value={form.budget} disabled={busy} onChange={e => change({ budget: e.target.value })} />
          <span className="meta">设为 0 可暂停请求。估算按耗时计算，实际费用以服务商账单为准。</span>
        </label>
      </>}

      <div className="row wrap gap8">
        <button className="btn btn--sm btn--primary" disabled={busy || !saved} type="button" onClick={() => void update(async () => {
          await runAction(() => saveLlm(form));
          return form.providerId ? '已保存，建议仍由你主动请求。' : '已关闭模型建议。';
        })}>保存设置</button>
        <button className="btn btn--sm" disabled={busy || !canTest} type="button" onClick={() => void update(async () => {
          const category = await testModelConnection();
          return category ? '测试通过。示例「晚上跑步三公里」分类为「' + MODEL_CATEGORIES[category] + '」。' : '没有收到可用建议，请核对已保存的连接设置。';
        })}>试一次</button>
      </div>
      {message && <p className="meta" role="status">{message}</p>}
      {saved && <p className="meta">{endpointHost
        ? '已保存接口 ' + endpointHost + ' · 已估算 ¥' + saved.spent + ' / ¥' + saved.budget
        : '当前为本机规则模式。'}</p>}
      {!!saved?.history.length && <details>
        <summary>查看最近的请求记录</summary>
        <ul className="list llm-trace">
          {saved.history.slice(-8).reverse().map((entry, i) => (
            <li key={entry.at + i} className="row spread">
              <span className="grow">{entry.purpose ?? '历史请求'} · {entry.provider}</span>
              <span className="meta num">{entry.ok == null ? '' : entry.ok ? '已返回' : '无建议'} · {entry.ms}ms</span>
            </li>
          ))}
        </ul>
        <button className="btn btn--sm btn--quiet" disabled={busy} type="button" onClick={() => void update(async () => {
          await runAction(clearLlmTrace);
          return '已清除请求记录和累计估算。';
        })}>清除请求记录和累计估算</button>
      </details>}
    </div>
  );
}
