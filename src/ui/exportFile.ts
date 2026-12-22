import { isNative, nativeSave } from '../core/native';
import { choose } from './decision';
import { toast } from './toast';

const destinations = [
  { label: '保存到下载目录', value: 'downloads' },
  { label: '另存为…', value: 'picker' },
  { label: '分享给其他应用', value: 'share' },
] as const;

function download(filename: string, mime: string, data: string, binary: boolean) {
  const url = binary ? 'data:' + mime + ';base64,' + data : URL.createObjectURL(new Blob([data], { type: mime }));
  try {
    const link = document.createElement('a');
    link.download = filename;
    link.href = url;
    link.click();
  } finally {
    if (!binary) setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}

export async function exportFile(filename: string, mime: string, build: () => Promise<string> | string, binary = false) {
  try {
    if (isNative()) {
      const choice = await choose('导出文件', filename, destinations.map(item => item.label));
      const destination = destinations[choice];
      if (!destination) return;
      const result = await nativeSave(filename, await build(), binary ? 'base64' : 'utf8', mime, destination.value);
      if (result.location) toast('已保存至' + result.location);
      return;
    }
    download(filename, mime, await build(), binary);
    toast('已开始下载 ' + filename);
  } catch (error) {
    await choose('导出未完成', error instanceof Error ? error.message : '请检查存储空间后再试。', []);
  }
}
