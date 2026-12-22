import { addDays } from '../core/date';
import { historySamples } from '../core/advice';
import { byIndex, transact } from './db';
import { reportItems } from './diff';
import type {TaskRow} from '../types';

export async function adviceData(tasks:TaskRow[], book:string) {
  const range=IDBKeyRange.bound(addDays(book,-180),book,false,true);
  const [logs,groups,reports,rulings]=await Promise.all([
    byIndex('log_entry','by_date',range),
    transact(['setting'],'readonly',tx=>tx.objectStore('setting').getAll(IDBKeyRange.bound('report_group:','report_group:\uffff'))),
    transact(['diff_report'],'readonly',tx=>tx.objectStore('diff_report').getAll(range)),
    byIndex('outcome','by_date_state',IDBKeyRange.bound([addDays(book,-180),''],[book,''],false,true)),
  ]);
  const names=new Map(groups.map(g=>[g.key.slice('report_group:'.length),g.value]));
  const unfinished=new Set(rulings.filter(o=>o.task_id && o.decided_by==='user' &&
    ['missed','partial','excluded','dropped','shifted'].includes(o.state)).map(o=>o.date+'|'+o.task_id));
  const ignored=new Set(logs.filter(l=>l.task_id && unfinished.has(l.date+'|'+l.task_id)).map(l=>l.id));
  for (const report of reports) {
    if (!report.confirmed_at) continue;
    for (const row of reportItems(report).items) {
      if (report.needs_recompute || !['done','early','overrun'].includes(row.bucket)) {
        for (const id of row.log_ids ?? []) ignored.add(id);
      }
    }
  }
  return {names,samples:historySamples(logs,tasks,names,book,ignored)};
}
