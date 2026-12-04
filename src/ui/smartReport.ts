import { useEffect, useState } from 'react';
import { fp } from '../core/normalize';
import { getModelSettings, organizeReport, validateSmartReport, type SmartReportInput, type SmartReportResult } from '../db/llm';

const OPT_IN = 'daydiff.report-smart-enabled';
const CACHE = 'daydiff.smart-report.v1';
type CacheEntry = { key: string; value: SmartReportResult };
type SmartReply = { status: 'ready'; value: SmartReportResult } | { status: 'failed' | 'unconfigured' | 'budget' };

export function smartReportEnabled(): boolean {
  try { return localStorage.getItem(OPT_IN) === '1'; }
  catch { return false; }
}

export function setSmartReportEnabled(enabled: boolean): void {
  localStorage.setItem(OPT_IN, enabled ? '1' : '0');
}
const pending = new Map<string, Promise<SmartReply>>();

function cacheEntries(): CacheEntry[] {
  try {
    const cached: unknown = JSON.parse(localStorage.getItem(CACHE) ?? '[]');
    return Array.isArray(cached) ? cached.filter(entry => entry && typeof entry.key === 'string') : [];
  } catch { return []; }
}

export async function loadSmartReport(input: SmartReportInput, evidenceKey: string): Promise<SmartReply> {
  const settings = await getModelSettings();
  if (!settings.url) return { status: 'unconfigured' };
  const key = fp([settings.url, settings.model, evidenceKey, input]);
  const cached = cacheEntries().find(entry => entry.key === key);
  const verified = cached && validateSmartReport(cached.value, input);
  if (verified) return { status: 'ready', value: verified };
  if (settings.spent >= settings.budget) return { status: 'budget' };
  const existing = pending.get(key);
  if (existing) return existing;
  const request = organizeReport(input).then((value): SmartReply => {
    if (!value) return { status: 'failed' };
    try { localStorage.setItem(CACHE, JSON.stringify([{ key, value }, ...cacheEntries().filter(entry => entry.key !== key)].slice(0, 8))); }
    catch { /* 本机存储不可用时仍可使用本次整理。 */ }
    return { status: 'ready', value };
  }).finally(() => pending.delete(key));
  pending.set(key, request);
  return request;
}

export function useSmartReport(enabled: boolean, input: SmartReportInput | undefined, evidenceKey: string) {
  const data = input ? JSON.stringify(input) : '';
  const hasInput = !!input && (input.goals.length > 0 || input.risks.length > 0 || input.reviews.length > 0);
  const key = enabled && hasInput && data && evidenceKey ? JSON.stringify([data, evidenceKey]) : '';
  const [attempt, setAttempt] = useState(0);
  const [reply, setReply] = useState<{ key: string; attempt: number; result: SmartReply } | null>(null);
  useEffect(() => {
    if (!key) { setReply(null); return; }
    let active = true;
    const [payload, evidence] = JSON.parse(key) as [string, string];
    void loadSmartReport(JSON.parse(payload), evidence)
      .then(result => { if (active) setReply({ key, attempt, result }); })
      .catch(() => { if (active) setReply({ key, attempt, result: { status: 'failed' } }); });
    return () => { active = false; };
  }, [key, attempt]);
  const current = key && reply?.key === key && reply.attempt === attempt ? reply.result : null;
  return {
    value: current?.status === 'ready' ? current.value : null,
    status: current?.status ?? (key ? 'loading' : 'idle'),
    retry: () => setAttempt(value => value + 1),
  };
}
