/**
 * 白屏防线（feature-gap B7）：任何一个页面抛错，都渲染一张能自证的卡，而不是整页空白。
 * 手机上白一次就直接劝退——这里给的是「出了什么事 + 两条出路」，并且把错误留在屏上可抄给我。
 */
import { Component, type ErrorInfo, type ReactNode } from 'react';

interface State { message: string | null }

export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  override state: State = { message: null };

  static getDerivedStateFromError(err: unknown): State {
    return { message: err instanceof Error ? err.message + (err.stack ? '\n' + err.stack.split('\n')[1].trim() : '') : String(err) };
  }

  override componentDidCatch(err: Error, info: ErrorInfo): void {
    console.error('[DayDiff] 渲染出错', err, info.componentStack);
  }

  override render(): ReactNode {
    if (!this.state.message) return this.props.children;
    return (
      <div className="page">
        <div className="card err-bo">
          <h1 className="page-title">这一页没画出来</h1>
          <p className="meta">数据还在本机，没有丢。把下面这行发给我就能定位。</p>
          <pre className="err-bo__msg">{this.state.message}</pre>
          <div className="row gap8">
            <button className="btn btn--primary" onClick={() => this.setState({ message: null })}>再试一次</button>
            <button className="btn btn--quiet" onClick={() => { window.location.hash = '#/today'; this.setState({ message: null }); }}>回今日页</button>
            <a className="btn btn--quiet" href="#/settings?s=data">导出快照备份</a>
          </div>
        </div>
      </div>
    );
  }
}
