import { useSyncExternalStore } from 'react';
import { isValidDate } from '../core/date';

const readHash = (): string => window.location.hash || '#/today';
function subscribe(onChange: () => void): () => void {
  window.addEventListener('hashchange', onChange);
  return () => window.removeEventListener('hashchange', onChange);
}

export function useHash(): string {
  return useSyncExternalStore(subscribe, readHash, () => '#/today');
}

export function routeQuery(hash: string): URLSearchParams {
  return new URLSearchParams(hash.split('?')[1] ?? '');
}

export function reviewActionLink(actionId: string, date: string, slotId?: string | null): string | null {
  if (actionId !== 'settle.day' && actionId !== 'ask.unknown') return null;
  return '#/reconcile?' + new URLSearchParams({ d: date, ...(slotId ? { item: slotId } : {}) }).toString();
}

export function replaceRouteQuery(route: string, params: URLSearchParams): void {
  const query = params.toString();
  const next = route + (query ? '?' + query : '');
  if (next === readHash()) return;
  window.history.replaceState(null, '', next);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
}

export function routeDate(raw: string | null, fallback: string, max: string): { value: string; invalid: boolean } {
  if (raw == null) return { value: fallback, invalid: false };
  if (isValidDate(raw) && raw <= max) return { value: raw, invalid: false };
  return { value: max, invalid: true };
}
