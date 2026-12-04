/**
 * 提醒中心（PRD §4.6）：顶部只占一条细条，其余在抽屉里逐条处置。
 * 不做「全部已读」——那等于把每条提醒的判定抹平（design §2）。
 */
import { useState } from 'react';
import { ChevronDown, ChevronUp, Lightbulb } from 'lucide-react';
import { REMINDER_ACTIONS } from '../core/reminder';
import { ackReminder, listFires, openReminders, silenceReminder } from '../db/notify';
import type { ReminderItem } from '../db/notify';
import { Sheet } from './sheet';
import { EmptyState } from './bits';
import { runAction, useLive } from './live';
import { reviewActionLink } from './route';
import { toast } from './toast';

export type ActionRunner = (actionId: string, arg?: { taskId?: string | null; slotId?: string | null }) => Promise<boolean | void>;

export function NudgeBar({ date, clock, showDayClose, onOpen }: { date: string; clock: string; showDayClose: boolean; onOpen: () => void }) {
  const { data } = useLive(async () =>
    (await openReminders(date, clock)).find(item => showDayClose || item.kind !== 'day_close') ?? null,
  [date, clock, showDayClose], null as ReminderItem | null);
  if (!data) return null;
  return (
    <div className="nudge" role="status">
      <Lightbulb size={16} aria-hidden="true" />
      <span className="nudge__text grow">{data.text}</span>
      <button className="btn btn--sm btn--text" type="button" onClick={onOpen}>看全部</button>
    </div>
  );
}

export function ReminderCenter({ open, onClose, date, clock, run, showDayClose = true }: {
  open: boolean; onClose: () => void; date: string; clock: string; run: ActionRunner; showDayClose?: boolean;
}) {
  const [showSkipped, setShowSkipped] = useState(false);
  const empty = { items: [] as ReminderItem[], fires: [] as { rule_id: string }[] };
  const { data } = useLive(
    async () => open ? ({
      items: (await openReminders(date, clock)).filter(item => showDayClose || item.kind !== 'day_close'),
      fires: await listFires(date),
    }) : empty,
    [open, date, clock, showDayClose], empty,
  );

  return (
    <Sheet open={open} title="今天的提醒" hint="一天最多 8 条，超预算的折成一句摘要" onClose={onClose}>
      {data.items.length === 0 && (
        <EmptyState title="没有要处理的提醒" hint="该说的都在今日页和对账里说过了。" />
      )}
      <ul className="col reminder">
        {data.items.map(it => (
          <li className="reminder__row card" key={it.rule_id}>
            <div className="row">
              <span className="grow">{it.text}</span>
              {it.at && <span className="meta num">{it.at}</span>}
            </div>
            {it.merged && it.merged.length > 0 && (
              <p className="meta">同一条事务的 {it.merged.length} 个理由合并到这里：{it.merged.join('、')}</p>
            )}
            <div className="row wrap reminder__acts">
              {it.actions.filter(action => action !== 'task.split' || it.task_id).slice(0, 2).map(action => {
                const label = REMINDER_ACTIONS[action] ?? action;
                const review = reviewActionLink(action, it.date, it.plan_slot_id);
                if (review) return <a className="btn chip" key={action} href={review}>{label}</a>;
                return <button className="btn chip" key={action} type="button"
                  onClick={async () => {
                    const target = { taskId: it.task_id, slotId: it.plan_slot_id };
                    if (action === 'task.split') {
                      if (await run(action, target)) onClose();
                    } else {
                      void runAction(() => ackReminder(it.rule_id, it.date));
                      void run(action, target);
                    }
                  }}
                >{label}</button>;
              })}
              <button
                className="btn chip" type="button"
                onClick={async () => {
                  await runAction(() => ackReminder(it.rule_id, it.date));
                  toast('今天这条已处置', { label: '这类都别提醒', run: async () => { await silenceReminder(it.kind); runAction(() => Promise.resolve()); } });
                }}
              >
                今天不用再提
              </button>
            </div>
          </li>
        ))}
      </ul>
      <button className="btn chip reminder__more" type="button" onClick={() => setShowSkipped(s => !s)}>
        {showSkipped ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
        为什么没提醒（{data.fires.length} 条已发 · 规则关掉的另算）
      </button>
      {showSkipped && (
        <p className="meta reminder__skip">
          发过：{data.fires.map(f => f.rule_id.split(':')[0]).join('、') || '无'}。
          关掉某类提醒去设置页「提醒」一节，随时能开回来。
        </p>
      )}
    </Sheet>
  );
}
