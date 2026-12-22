import { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';

type Decision = { trigger: Element | null; title: string; detail: string; actions: string[]; finish: (choice: number) => void };
let display: ((value: Decision | null) => void) | undefined;
let pending: Decision | null = null;

export function choose(title: string, detail: string, actions: string[]): Promise<number> {
  if (!display || pending) return Promise.resolve(-1);
  return new Promise(resolve => {
    const finish = (choice: number) => {
      pending = null;
      display?.(null);
      resolve(choice);
    };
    pending = { trigger: document.activeElement, title, detail, actions, finish };
    display?.(pending);
  });
}

export const confirmConflict = async (detail: string) =>
  (await choose('时间有冲突', detail, ['仍然安排'])) === 0;

export function DecisionHost() {
  const [request, setRequest] = useState<Decision | null>(null);
  useEffect(() => {
    display = setRequest;
    const cancel = () => pending?.finish(-1);
    window.addEventListener('hashchange', cancel);
    return () => {
      display = undefined;
      cancel();
      window.removeEventListener('hashchange', cancel);
    };
  }, []);
  if (!request) return null;
  return <Dialog.Root open onOpenChange={open => { if (!open) request.finish(-1); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="sheet__overlay decision-backdrop" />
      <Dialog.Content className="decision" onCloseAutoFocus={event => {
        event.preventDefault();
        if (!pending && request.trigger instanceof HTMLElement && request.trigger.isConnected) {
          request.trigger.focus({ preventScroll: true });
        }
      }}>
        <Dialog.Title className="card-title">{request.title}</Dialog.Title>
        <Dialog.Description className="meta">{request.detail}</Dialog.Description>
        {request.actions.map((label, index) => <button key={label} type="button"
          className={index ? 'btn' : 'btn btn--primary'} onClick={() => request.finish(index)}>{label}</button>)}
        <Dialog.Close className="btn btn--quiet">{request.actions.length ? '取消' : '知道了'}</Dialog.Close>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
