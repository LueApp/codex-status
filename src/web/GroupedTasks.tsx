import { Activity, type ReactNode } from 'react';
import type { Task } from '../shared/events.js';

interface Entry {
  task: Task;
  scope?: string;
}
function groupKey({ task, scope }: Entry) {
  return task.coordination && JSON.stringify([scope, task.coordination.group]);
}

// On an unfiltered Active view, keep idle or finished peers beside active work.
// Search, location and status-specific views continue to show exact matches.
export function withGroupContext<T extends Entry>(all: T[], matches: T[], include: boolean) {
  if (!include) return matches;
  const groups = new Set(matches.map(groupKey).filter((key) => key !== undefined));
  if (!groups.size) return matches;
  const matched = new Set(matches);
  return all.filter((entry) => {
    const group = groupKey(entry);
    return matched.has(entry) || (group !== undefined && groups.has(group));
  });
}

export function GroupedTasks<T extends Entry>({
  entries,
  visible,
  retainHidden = false,
  render,
}: {
  entries: T[];
  visible: Set<T>;
  retainHidden?: boolean;
  render: (entry: T) => ReactNode;
}) {
  const groups = new Map<string, T[]>();
  for (const entry of entries) {
    const key = groupKey(entry);
    if (!key) continue;
    const peers = groups.get(key) ?? [];
    peers.push(entry);
    groups.set(key, peers);
  }
  const shown = (entry: T) => visible.has(entry);
  const card = (entry: T) =>
    !shown(entry) && !retainHidden ? null : (
      <Activity
        key={JSON.stringify(['task', entry.scope, entry.task.id])}
        mode={shown(entry) ? 'visible' : 'hidden'}
      >
        {render(entry)}
      </Activity>
    );
  const rendered = new Set<string>();
  return (
    <div className="task-grid">
      {entries.map((entry) => {
        const key = groupKey(entry);
        if (!key) return card(entry);
        if (rendered.has(key)) return null;
        const members = groups.get(key)!;
        // Keep the group's position tied to its first matching task in the attention order.
        const groupVisible = members.some(shown);
        if (!shown(entry) && (groupVisible || !retainHidden)) return null;
        rendered.add(key);
        const lead = members.find((m) => m.task.coordination!.role === 'coordinator');
        const participants = members.filter((m) => m !== lead);
        const title = lead?.task.title ?? entry.task.coordination!.coordinator;
        return (
          <Activity key={key} mode={groupVisible ? 'visible' : 'hidden'}>
            <section
              className="coordination-group"
              data-group-id={entry.task.coordination!.group}
              aria-label={`Coordination group for ${title}`}
            >
              <header className="coordination-group-title">
                <span>Coordination group</span>
                <h3>{title}</h3>
              </header>
              <div className="coordination-group-cards">
                {lead && (
                  <div className="group-lead" hidden={!shown(lead)}>
                    {card(lead)}
                  </div>
                )}
                {participants.length > 0 && (
                  <div className="group-participants" hidden={!participants.some(shown)}>
                    {participants.map(card)}
                  </div>
                )}
              </div>
            </section>
          </Activity>
        );
      })}
    </div>
  );
}
