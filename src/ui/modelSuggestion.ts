import { useEffect, useRef, useState } from 'react';
import { modelSuggestionAvailable } from '../db/llm';
import { useLive } from './live';

export function useModelAvailable(open: boolean): boolean {
  return useLive(() => open ? modelSuggestionAvailable() : Promise.resolve(false), [open], false).data;
}

type Reply<T> = { key: string; status: 'loading' | 'empty' } | { key: string; status: 'ready'; value: T };

/** 只由按钮调用。输入变化或弹层关闭时，使旧请求的建议失效。 */
export function useModelSuggestion<T>(key: string) {
  const [reply, setReply] = useState<Reply<T> | null>(null);
  const sequence = useRef(0);
  const pendingKey = useRef('');
  useEffect(() => {
    setReply(null);
    return () => { sequence.current++; pendingKey.current = ''; };
  }, [key]);

  async function ask(run: () => Promise<T | null>) {
    if (!key || pendingKey.current === key) return;
    pendingKey.current = key;
    const id = ++sequence.current;
    setReply({ key, status: 'loading' });
    let answer: T | null = null;
    try {
      answer = await run();
    } catch {
      // 连接失败时保留本地表单。
    }
    if (id !== sequence.current) return;
    pendingKey.current = '';
    setReply(answer == null ? { key, status: 'empty' } : { key, status: 'ready', value: answer });
  }

  return { reply: reply?.key === key ? reply : null, ask };
}
