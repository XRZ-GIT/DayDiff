/**
 * B4：把一段账导出成一张能发出去的竖版卡（1080×1350，小红书/朋友圈的比例）。
 * 拆成两层是为了能测：**cardLines 是纯函数**（数字口径全在这儿），drawCard 只负责画。
 * 节点环境没有 canvas，所以单测只钉纯函数那层，画出来的样子靠屏上看。
 *
 * 颜色一律现读 CSS 变量（§9 第 1 项：src 里不许出现裸色值）——卡片与界面必须同色系，
 * 不然分享出去的图就成了另一套设计，token 白改。
 */
import { pctLabel } from '../core/report';
import { formatDuration } from '../core/date';
import { isNative, nativeSave } from '../core/native';

export interface CardInput {
  label: string;
  planned_min: number;
  done_min: number;
  unplanned_min: number;
  unknown_min: number;
  /** 完成度那把尺子：做成件数 ÷ 排了件数（11-26 口径，不再拿分钟比） */
  rate: number | null;
  done_cnt: number; planned_cnt: number;
  settledDays: number;
  windowDays: number;
}

export interface CardLine { text: string; kind: 'brand' | 'big' | 'title' | 'stat' | 'foot' }

/** 数字一律封顶显示（>100% 印 100%+），空账要说空账，不拿 0% 装作"做完了 0" */
export function cardLines(i: CardInput): CardLine[] {
  const empty = i.planned_cnt === 0 && i.planned_min === 0 && i.done_min === 0;
  return [
    { kind: 'brand', text: 'DayDiff · 计划-实际对账' },
    { kind: 'title', text: i.label },
    { kind: 'big', text: empty ? '—' : pctLabel(i.rate) },
    { kind: 'stat', text: empty ? '这段还没结过账' : `做成 ${i.done_cnt}/${i.planned_cnt} 件 · 排了 ${formatDuration(i.planned_min)}` },
    { kind: 'stat', text: `计划外 ${formatDuration(i.unplanned_min)} · 没判定 ${formatDuration(i.unknown_min)}` },
    { kind: 'stat', text: `${i.settledDays}/${i.windowDays} 天已结账` },
    { kind: 'foot', text: '数据只存本机 · 完成度 = 做成件数 / 排了件数' },
  ];
}

const W = 1080;
const H = 1350;

/** 现读 token；拿不到就退回浏览器系统色，宁可朴素也不能带死值 */
function tok(name: string, fallback: string): string {
  if (typeof document === 'undefined') return fallback;
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

export function drawCard(canvas: HTMLCanvasElement, lines: CardLine[]): void {
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const paper = tok('--bg', 'Canvas');
  const ink = tok('--ink-1', 'CanvasText');
  const soft = tok('--ink-2', 'GrayText');
  const accent = tok('--accent', 'Link');
  const actual = tok('--actual', 'Link');
  const edge = tok('--border', 'GrayText');

  ctx.fillStyle = paper;
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = edge;
  ctx.lineWidth = 3;
  ctx.strokeRect(40, 40, W - 80, H - 80);

  let y = 150;
  for (const l of lines) {
    ctx.textAlign = l.kind === 'big' ? 'center' : 'left';
    ctx.font = l.kind === 'big' ? '700 218px system-ui, sans-serif'
      : l.kind === 'title' ? '700 60px system-ui, sans-serif'
        : l.kind === 'brand' ? '600 38px system-ui, sans-serif'
          : l.kind === 'foot' ? '400 30px system-ui, sans-serif' : '500 46px system-ui, sans-serif';
    ctx.fillStyle = l.kind === 'big' ? accent : l.kind === 'foot' ? soft : ink;
    ctx.fillText(l.text, l.kind === 'big' ? W / 2 : 100, y);
    y += l.kind === 'big' ? 250 : l.kind === 'title' ? 108 : 92;
  }
  ctx.fillStyle = actual;
  ctx.fillRect(100, H - 150, 260, 10);
}

/** 触发下载；老浏览器拿不到 toBlob 就退回 dataURL */
export function exportCard(lines: CardLine[], filename: string): void {
  const c = document.createElement('canvas');
  drawCard(c, lines);
  if (isNative()) {
    // dataURL 在 WebView 里同样落不了地，剥掉头部的 base64 交给文件系统
    void nativeSave(filename, c.toDataURL('image/png').split(',')[1], 'base64')
      .catch(e => window.alert('卡片没存下：' + String(e instanceof Error ? e.message : e)));
    return;
  }
  const a = document.createElement('a');
  a.download = filename;
  a.href = c.toDataURL('image/png');
  a.click();
}
