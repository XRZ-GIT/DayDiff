import { dayKeyFor } from '../core/date';
import type { ConstraintEventRow, LongConstraintRow } from '../types';
import { transact } from './db';

const eventRange = (id: string) => IDBKeyRange.bound([id, ''], [id, '\uffff']);

export async function createConstraint(title: string, now = new Date()) {
  const name = title.trim();
  if (!name) return null;
  const row: LongConstraintRow = await transact(['long_constraint', 'setting'], 'readwrite', async tx => {
    const cut = Number((await tx.objectStore('setting').get('day_cut_hour'))?.value ?? '4');
    const value = { id: crypto.randomUUID(), title: name, start_date: dayKeyFor(now, cut), started_at: now.toISOString(), end_date: null, ended_at: null };
    await tx.objectStore('long_constraint').add(value);
    return value;
  });
  return { row, revert: () => transact(['long_constraint', 'constraint_event'], 'readwrite', async tx => {
    const store = tx.objectStore('long_constraint');
    if (JSON.stringify(await store.get(row.id)) !== JSON.stringify(row)) return;
    if (await tx.objectStore('constraint_event').index('by_constraint_at').count(eventRange(row.id))) return;
    await store.delete(row.id);
  }) };
}

export async function renameConstraint(id: string, title: string) {
  const name = title.trim();
  if (!name) return null;
  const previous = await transact(['long_constraint'], 'readwrite', async tx => {
    const store = tx.objectStore('long_constraint');
    const row = await store.get(id);
    if (!row || row.title === name) return null;
    await store.put({ ...row, title: name });
    return row.title;
  });
  if (previous === null) return null;
  return () => transact(['long_constraint'], 'readwrite', async tx => {
    const store = tx.objectStore('long_constraint');
    const row = await store.get(id);
    if (row?.title === name) await store.put({ ...row, title: previous });
  });
}

export async function endConstraint(id: string, now = new Date()) {
  const endedAt = now.toISOString();
  const saved = await transact(['long_constraint', 'setting'], 'readwrite', async tx => {
    const store = tx.objectStore('long_constraint');
    const row = await store.get(id);
    if (!row || row.ended_at) return false;
    const cut = Number((await tx.objectStore('setting').get('day_cut_hour'))?.value ?? '4');
    const date = dayKeyFor(now, cut);
    await store.put({ ...row, end_date: date < row.start_date ? row.start_date : date, ended_at: endedAt });
    return true;
  });
  if (!saved) return null;
  return () => transact(['long_constraint'], 'readwrite', async tx => {
    const store = tx.objectStore('long_constraint');
    const row = await store.get(id);
    if (row?.ended_at === endedAt) await store.put({ ...row, end_date: null, ended_at: null });
  });
}

export async function recordConstraintEvent(id: string, now = new Date()) {
  const row = await transact(['long_constraint', 'constraint_event', 'setting'], 'readwrite', async tx => {
    const rule = await tx.objectStore('long_constraint').get(id);
    if (!rule || rule.ended_at) return null;
    const cut = Number((await tx.objectStore('setting').get('day_cut_hour'))?.value ?? '4');
    const event: ConstraintEventRow = { id: crypto.randomUUID(), constraint_id: id, date: dayKeyFor(now, cut), occurred_at: now.toISOString() };
    await tx.objectStore('constraint_event').add(event);
    return event;
  });
  if (!row) return null;
  return () => transact(['constraint_event'], 'readwrite', async tx => {
    const store = tx.objectStore('constraint_event');
    if (JSON.stringify(await store.get(row.id)) === JSON.stringify(row)) await store.delete(row.id);
  });
}

export async function removeConstraintEvent(id: string) {
  const row = await transact(['constraint_event'], 'readwrite', async tx => {
    const store = tx.objectStore('constraint_event');
    const event = await store.get(id);
    if (event) await store.delete(id);
    return event;
  });
  if (!row) return null;
  return () => transact(['long_constraint', 'constraint_event'], 'readwrite', async tx => {
    const store = tx.objectStore('constraint_event');
    if (await tx.objectStore('long_constraint').get(row.constraint_id) && !await store.get(id)) await store.add(row);
  });
}

export function constraintOverview(date: string, includeEnded: boolean) {
  return transact(['long_constraint', 'constraint_event'], 'readonly', async tx => {
    const events = tx.objectStore('constraint_event');
    const [rules, onDate] = await Promise.all([tx.objectStore('long_constraint').getAll(), events.index('by_date').getAll(date)]);
    const counts = eventCounts(onDate);
    return Promise.all(rules.filter(row => includeEnded || !row.ended_at)
      .sort((a, b) => (b.ended_at ?? b.started_at).localeCompare(a.ended_at ?? a.started_at))
      .map(async rule => ({ ...rule, total: await events.index('by_constraint_at').count(eventRange(rule.id)), today: counts.get(rule.id) ?? 0 })));
  });
}

export async function constraintHistory(id: string, limit: number) {
  return transact(['constraint_event'], 'readonly', async tx => {
    const index = tx.objectStore('constraint_event').index('by_constraint_at');
    const rows: ConstraintEventRow[] = [];
    for (let cursor = await index.openCursor(eventRange(id), 'prev'); cursor && rows.length < limit; cursor = await cursor.continue()) {
      rows.push(cursor.value);
    }
    return rows;
  });
}

function eventCounts(events: ConstraintEventRow[]) {
  const counts = new Map<string, number>();
  for (const event of events) counts.set(event.constraint_id, (counts.get(event.constraint_id) ?? 0) + 1);
  return counts;
}

export async function constraintRange(from: string, to: string): Promise<{ rules: LongConstraintRow[]; events: ConstraintEventRow[] }> {
  if (to < from) return { rules: [], events: [] };
  return transact(['long_constraint', 'constraint_event'], 'readonly', async tx => {
    const [rules, events] = await Promise.all([
      tx.objectStore('long_constraint').getAll(), tx.objectStore('constraint_event').index('by_date').getAll(IDBKeyRange.bound(from, to)),
    ]);
    const recorded = new Set(events.map(event => event.constraint_id));
    return { rules: rules.filter(rule => recorded.has(rule.id) || rule.start_date <= to && (!rule.end_date || rule.end_date >= from)), events };
  });
}

export async function constraintPeriod(from: string, to: string) {
  const { rules, events } = await constraintRange(from, to);
  const counts = eventCounts(events);
  return rules.map(rule => ({ id: rule.id, title: rule.title, count: counts.get(rule.id) ?? 0 }))
    .sort((a, b) => b.count - a.count || a.title.localeCompare(b.title, 'zh'));
}
