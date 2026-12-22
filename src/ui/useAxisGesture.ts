import { useEffect, useRef, useState, type RefObject } from 'react';
import { snap, type Range } from '../core/timeline';
import type { DayBlock } from '../db/day';

type Edge = 'start' | 'end' | 'move';
type Drag = Range & { block?: DayBlock; side?: string };
type Options = {
  canvas: RefObject<HTMLDivElement | null>;
  at: (y: number) => number;
  first: number;
  last: number;
  zoom: number;
  scale: (zoom: number, y: number) => void;
  movable: DayBlock[];
  finish: (d: Drag) => void;
};

// 轻扫留给原生滚动。只有长按成立、拖手柄或双指缩放时才拦截浏览器默认动作。
export function useAxisGesture(options: Options) {
  const current = useRef(options);
  current.current = options;
  const [drag, setDrag] = useState<Drag | null>(null);
  const [selected, select] = useState('');
  const suppress = useRef(0);
  useEffect(() => {
    const node = current.current.canvas.current;
    if (!node) return;
    let pending: { x: number; y: number; origin: number; edge: Edge; block?: DayBlock; side?: string } | undefined;
    let active: Drag | undefined;
    let pinching = false, distance = 0, zoom = 1, timer = 0;
    function reset() {
      window.clearTimeout(timer);
      active = pending = undefined;
      pinching = false;
      setDrag(null);
    }
    function begin(el: HTMLElement, x: number, y: number) {
      reset();
      const id = el.closest<HTMLElement>('[data-slot]')?.dataset.slot;
      const block = current.current.movable.find(b => b.id === id);
      if (!block && !el.closest('.timeline-space:not(:disabled)')) return;
      const edge = el.closest<HTMLElement>('[data-edge]')?.dataset.edge as Edge | undefined;
      pending = { x, y, origin: current.current.at(y), edge: edge ?? 'move', block,
        side: el.closest<HTMLElement>('[data-side]')?.dataset.side };
      const activate = () => {
        if (!pending) return;
        const start = Math.max(current.current.first, Math.min(current.current.last - 15, snap(pending.origin)));
        active = { start: block?.start ?? start, end: block?.end ?? start + 15, block, side: pending.side };
        select(block?.id ?? '');
        setDrag(active);
        navigator.vibrate?.(15);
      };
      if (edge) activate();
      else timer = window.setTimeout(activate, 350);
    }
    function move(x: number, y: number, ev: Event) {
      if (!pending) return;
      const { origin, block, edge } = pending;
      if (!active) {
        if (Math.hypot(x - pending.x, y - pending.y) > 8) reset();
        return;
      }
      if (ev.cancelable) ev.preventDefault();
      const { at, first, last } = current.current;
      const now = Math.max(first, Math.min(last, snap(at(y))));
      const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
      if (!block) {
        const anchor = clamp(snap(origin), first, last - 15);
        active.start = Math.min(anchor, now);
        active.end = now === anchor ? anchor + 15 : Math.max(anchor, now);
      } else if (edge === 'start') active.start = clamp(now, first, block.end - 1);
      else if (edge === 'end') active.end = clamp(now, block.start + 1, last);
      else {
        const len = block.end - block.start;
        active.start = clamp(block.start + snap(at(y) - origin), first, last - len);
        active.end = active.start + len;
      }
      setDrag({ ...active });
    }
    function finish() {
      if (active || pinching) suppress.current = performance.now() + 450;
      if (active && (!active.block || active.start !== active.block.start || active.end !== active.block.end)) {
        current.current.finish(active);
        select('');
      }
      reset();
    }
    function pinch(t: TouchList) { return Math.max(1, Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY)); }
    function touch(e: TouchEvent) {
      if (e.touches.length === 2) {
        reset();
        pinching = true;
        distance = pinch(e.touches);
        zoom = current.current.zoom;
        if (e.cancelable) e.preventDefault();
      } else if (e.touches.length === 1) begin(e.target as HTMLElement, e.touches[0].clientX, e.touches[0].clientY);
    }
    function slide(e: TouchEvent) {
      if (pinching && e.touches.length === 2) {
        if (e.cancelable) e.preventDefault();
        current.current.scale(zoom * pinch(e.touches) / distance, (e.touches[0].clientY + e.touches[1].clientY) / 2);
      } else if (e.touches.length === 1) move(e.touches[0].clientX, e.touches[0].clientY, e);
    }
    function mouse(e: MouseEvent) {
      if (e.button === 0 && performance.now() >= suppress.current) begin(e.target as HTMLElement, e.clientX, e.clientY);
    }
    function track(e: MouseEvent) { move(e.clientX, e.clientY, e); }
    function cancelClick(e: MouseEvent) {
      if (e.detail && performance.now() < suppress.current) { e.preventDefault(); e.stopPropagation(); }
    }
    function menu(e: Event) { if (pending) e.preventDefault(); }
    node.addEventListener('touchstart', touch, { passive: false });
    node.addEventListener('touchmove', slide, { passive: false });
    node.addEventListener('touchend', finish);
    node.addEventListener('touchcancel', reset);
    node.addEventListener('mousedown', mouse);
    node.addEventListener('contextmenu', menu);
    node.addEventListener('click', cancelClick, true);
    window.addEventListener('mousemove', track);
    window.addEventListener('mouseup', finish);
    window.addEventListener('blur', reset);
    return () => {
      window.clearTimeout(timer);
      node.removeEventListener('touchstart', touch);
      node.removeEventListener('touchmove', slide);
      node.removeEventListener('touchend', finish);
      node.removeEventListener('touchcancel', reset);
      node.removeEventListener('mousedown', mouse);
      node.removeEventListener('contextmenu', menu);
      node.removeEventListener('click', cancelClick, true);
      window.removeEventListener('mousemove', track);
      window.removeEventListener('mouseup', finish);
      window.removeEventListener('blur', reset);
    };
  }, []);
  return { drag, selected, select };
}
