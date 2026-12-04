/**
 * 弹层（design §5 Sheet）：移动端底部 72%、桌面右侧 420px，同一时刻只允许一层。
 * 二层弹层会让「关掉这层还剩什么」变成猜谜，所以抢锁失败直接不渲染——
 * 需要更多信息时把内容并进这层，或者先关掉再开。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';

let holder = 0;
let seq = 0;

export interface SheetProps {
  open: boolean;
  title: string;
  /** 关掉之后要把结果交给调用方（如选定事务、写完库）时用它；纯查看可省 */
  onClose?: () => void;
  dismissible?: boolean;
  children: ReactNode;
  /** 底部动作条：最多三个主动作（design §1 P4） */
  footer?: ReactNode;
  /** 说明行，跟在标题下面一句话 */
  hint?: string;
}

export function Sheet({ open, title, onClose, children, footer, hint, dismissible = true }: SheetProps) {
  const mine = useRef(0);
  const [claimed, setClaimed] = useState(false);

  useEffect(() => {
    if (!open) return undefined;
    if (holder && holder !== mine.current) return undefined;   // 已经有一层，不抢
    mine.current = ++seq;
    holder = mine.current;
    setClaimed(true);
    return () => {
      if (holder === mine.current) holder = 0;
      setClaimed(false);
    };
  }, [open]);

  if (!open || !claimed) return null;
  return (
    <Dialog.Root open onOpenChange={(next) => { if (!next && dismissible) { holder = 0; setClaimed(false); onClose?.(); } }}>
      <Dialog.Portal>
        <Dialog.Overlay className="sheet__overlay" />
        <Dialog.Content className="sheet pop" {...(hint ? {} : { 'aria-describedby': undefined })}>
          <header className="sheet__head">
            <Dialog.Title className="card-title">{title}</Dialog.Title>
            <Dialog.Close className="iconbtn" aria-label="关闭" disabled={!dismissible}><X size={18} /></Dialog.Close>
          </header>
          {hint && <Dialog.Description className="meta sheet__hint">{hint}</Dialog.Description>}
          <div className="sheet__body">{children}</div>
          {footer && <footer className="sheet__foot row wrap">{footer}</footer>}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
