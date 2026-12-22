/**
 * 弹层（design §5 Sheet）：移动端底部 72%、桌面右侧 420px，同一时刻只允许一层。
 * 二层弹层会让「关掉这层还剩什么」变成猜谜，所以抢锁失败直接不渲染——
 * 需要更多信息时把内容并进这层，或者先关掉再开。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { isAndroid } from '../core/native';
import { ToastHost } from './toast';

let holder = 0;
let seq = 0;

export interface SheetProps {
  open: boolean;
  title: string;
  /** 关掉之后要把结果交给调用方（如选定事务、写完库）时用它；纯查看可省 */
  onClose?: () => void;
  dismissible?: boolean;
  actionFeedback?: boolean;
  compact?: boolean;
  header?: ReactNode;
  children: ReactNode;
  /** 底部动作条：最多三个主动作（design §1 P4） */
  footer?: ReactNode;
  /** 说明行，跟在标题下面一句话 */
  hint?: string;
}

export function Sheet({ open, title, onClose, children, footer, hint, dismissible = true, actionFeedback = false, compact = false, header }: SheetProps) {
  const mine = useRef(0);
  const trigger = useRef<HTMLElement | null>(null);
  const [claimed, setClaimed] = useState(false);

  useEffect(() => {
    if (!open) return undefined;
    if (holder && holder !== mine.current) return undefined;   // 已经有一层，不抢
    trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    mine.current = ++seq;
    holder = mine.current;
    setClaimed(true);
    return () => {
      if (holder === mine.current) holder = 0;
      setClaimed(false);
    };
  }, [open]);

  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!open || !compact || !claimed || !viewport || isAndroid()) return;
    const resize = () => {
      const el = panel.current;
      if (!el) return;
      el.style.setProperty('--visible-height', viewport.height + 'px');
      el.style.setProperty('--keypad', Math.max(0, window.innerHeight - viewport.offsetTop - viewport.height) + 'px');
    };
    resize();
    viewport.addEventListener('resize', resize);
    viewport.addEventListener('scroll', resize);
    return () => {
      viewport.removeEventListener('resize', resize);
      viewport.removeEventListener('scroll', resize);
    };
  }, [open, compact, claimed]);
  if (!open || !claimed) return null;
  return (
    <Dialog.Root open onOpenChange={(next) => { if (!next && dismissible) { holder = 0; setClaimed(false); onClose?.(); } }}>
      <Dialog.Portal>
        <Dialog.Overlay className="sheet__overlay" />
        <Dialog.Content ref={panel} className={'sheet pop' + (compact ? ' sheet-entry' : '')}
          onOpenAutoFocus={event => {
            if (!compact) return;
            const input = (event.target as HTMLElement).querySelector<HTMLInputElement>('[data-entry="title"]');
            if (input && !input.value) { event.preventDefault(); input.focus({ preventScroll: true }); }
          }} {...(hint ? {} : { 'aria-describedby': undefined })}
          onCloseAutoFocus={event => {
            event.preventDefault();
            if (document.querySelector('[aria-modal="true"], .sheet[role="dialog"]')) return;
            const target = trigger.current;
            if (target?.isConnected && target.getClientRects().length && !target.matches(':disabled, body')) {
              target.focus({ preventScroll: true });
            } else document.querySelector<HTMLElement>('.main')?.focus({ preventScroll: true });
          }}>
          <header className="sheet__head">
            <Dialog.Title className={header ? 'visually-hidden' : 'card-title'}>{title}</Dialog.Title>
            {header}
            <Dialog.Close className="iconbtn" aria-label="关闭" disabled={!dismissible}><X size={18} /></Dialog.Close>
          </header>
          {hint && <Dialog.Description className="meta sheet__hint">{hint}</Dialog.Description>}
          <div className="sheet__body">{children}</div>
          {actionFeedback && <ToastHost inSheet />}
          {footer && <footer className="sheet__foot row wrap">{footer}</footer>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
