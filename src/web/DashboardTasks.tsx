import type { ReactNode } from 'react';
import { compareTaskAttention, type Task } from '../shared/events.js';
import { GroupedTasks, withGroupContext } from './GroupedTasks.js';
import { LocationPicker } from './LocationPicker.js';
import { Icon } from './TaskViews.js';
import { isOpenTask } from './task-actions.js';

const views = {
  active: ['Active', 'Open tasks'],
  attention: ['Needs attention', 'Ready for your attention'],
  finished: ['Finished', 'Ended runs & reported completions'],
  all: ['All tasks', 'All monitored tasks'],
};
export type TaskView = keyof typeof views;
export const defaultFilters = {
  view: 'active' as TaskView,
  query: '',
  machine: 'all',
  location: '',
};

interface DashboardEntry {
  task: Task;
  scope?: string;
  machineName?: string;
  needsAttention: boolean;
}

export function DashboardTasks<T extends DashboardEntry>({
  entries,
  workspace = 'all',
  filters,
  onFilters,
  loaded,
  truncated,
  machines,
  render,
  retainHidden,
  onGuide,
  reviewError,
}: {
  entries: T[];
  workspace?: string;
  filters: typeof defaultFilters;
  onFilters: (next: typeof defaultFilters) => void;
  loaded: boolean;
  truncated: boolean;
  machines: { id: string; name: string }[];
  render: (entry: T) => ReactNode;
  retainHidden?: boolean;
  onGuide: () => void;
  reviewError?: { taskId: string; text: string } | null;
}) {
  const { view, query, machine, location } = filters;
  const sorted = [...entries].sort(
    (a, b) => compareTaskAttention(a.task, b.task) || (a.scope ?? '').localeCompare(b.scope ?? ''),
  );
  const scoped = sorted.filter((entry) => workspace === 'all' || workspace === entry.scope);
  const byView = {
    active: scoped.filter(({ task }) => isOpenTask(task)),
    attention: scoped.filter((entry) => entry.needsAttention),
    finished: scoped.filter(({ task }) =>
      ['completed', 'failed', 'interrupted'].includes(task.status),
    ),
    all: scoped,
  };
  const matchesMachine = (entry: T) =>
    machine === 'all' || machine === (entry.scope ?? entry.task.machine);
  const byMachine = byView[view].filter(matchesMachine);
  const locations = new Map<string, number>();
  for (const { task } of byMachine) {
    const path = task.workingDirectory || task.project;
    locations.set(path, (locations.get(path) ?? 0) + 1);
  }
  const search = query.toLowerCase();
  const matches = byMachine.filter(
    ({ task, machineName }) =>
      (!location || (task.workingDirectory || task.project) === location) &&
      `${machineName ?? task.machine} ${task.title} ${task.objective} ${task.project} ${task.workingDirectory ?? ''}`
        .toLowerCase()
        .includes(search),
  );
  const cards = withGroupContext(
    scoped.filter(matchesMachine),
    matches,
    view === 'active' && !query && !location,
  );
  const filtered = !!(query || location || machine !== 'all');
  const selectView = (view: TaskView) => onFilters({ ...filters, view });
  const stats: { name: string; count: number; icon: string; tone: string; view: TaskView }[] = [
    {
      name: 'In progress',
      count: scoped.filter(({ task }) => task.status === 'running').length,
      icon: 'pulse',
      tone: 'teal',
      view: 'active',
    },
    {
      name: 'Input requested',
      count: scoped.filter(({ task }) => task.status === 'needs_input' || task.questionControl)
        .length,
      icon: 'alert',
      tone: 'amber',
      view: 'attention',
    },
    {
      name: 'Review outcome',
      count: scoped.filter(({ task }) => task.status === 'review').length,
      icon: 'clock',
      tone: 'purple',
      view: 'attention',
    },
    {
      name: 'Completed',
      count: scoped.filter(({ task }) => task.status === 'completed').length,
      icon: 'check',
      tone: 'gray',
      view: 'finished',
    },
  ];
  return (
    <>
      {reviewError && !matches.some(({ task }) => task.id === reviewError.taskId) && (
        <p className="warning" role="alert">
          {reviewError.text}
        </p>
      )}
      {scoped.some(({ task }) => task.demo) && (
        <div className="demo-banner">
          <span className="demo-label">DEMO</span>
          <span>
            Sample tasks are included for preview. Each is labeled; machine heartbeats are
            simulated.
          </span>
        </div>
      )}
      <div className="stats-grid">
        {stats.map((stat) => (
          <button className="stat" key={stat.name} onClick={() => selectView(stat.view)}>
            <span className={`stat-icon ${stat.tone}`}>
              <Icon name={stat.icon} />
            </span>
            <span>
              <span className="stat-label">{stat.name}</span>
              <strong>{String(stat.count).padStart(2, '0')}</strong>
            </span>
          </button>
        ))}
      </div>
      <LocationPicker
        kind="tasks"
        value={location}
        disabled={!loaded}
        locations={[...locations]
          .map(([path, count]) => ({ path, count }))
          .sort((a, b) => a.path.localeCompare(b.path))}
        onChange={(location) => onFilters({ ...filters, location })}
      />
      <div className="tasks-toolbar">
        <div className="view-tabs" aria-label="Task views">
          {(Object.keys(views) as TaskView[]).map((key) => (
            <button
              key={key}
              className={view === key ? 'selected' : ''}
              aria-pressed={view === key}
              onClick={() => selectView(key)}
            >
              {views[key][0]}
              <span>{byView[key].length}</span>
            </button>
          ))}
        </div>
        <div className="filters">
          <label className="search">
            <Icon name="search" size={16} />
            <input
              placeholder="Search tasks…"
              aria-label="Search tasks"
              value={query}
              onChange={(e) => onFilters({ ...filters, query: e.target.value })}
            />
          </label>
          <select
            aria-label="Filter by machine"
            value={machine}
            onChange={(e) => onFilters({ ...filters, machine: e.target.value, location: '' })}
          >
            <option value="all">All machines</option>
            {machines.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="list-caption">
        <span>{views[view][1]}</span>
        <span>
          {cards.length} {cards.length === 1 ? 'task' : 'tasks'} · latest attention first
        </span>
      </div>
      {truncated && (
        <p className="warning">
          Showing up to 500 tasks per service. Older tasks remain in the database.
        </p>
      )}
      <GroupedTasks
        entries={sorted}
        visible={new Set(cards)}
        retainHidden={retainHidden}
        render={render}
      />
      {loaded && cards.length === 0 && (
        <div className="empty-state">
          <span>
            <Icon name="grid" size={28} />
          </span>
          <h2>{filtered ? 'No matching tasks' : 'A clear view, ready for work.'}</h2>
          <p>
            {filtered
              ? 'Try another search, location, or machine filter.'
              : 'Tasks launched through the collector appear here. Tasks awaiting review stay open for a follow-up.'}
          </p>
          <button onClick={() => (filtered ? onFilters({ ...defaultFilters, view }) : onGuide())}>
            {filtered ? 'Clear filters' : 'Open connection guide'}
            <Icon name="chevron" size={14} />
          </button>
        </div>
      )}
      <p className="overview-footnote">
        <Icon name="pulse" size={14} /> Quiet doesn’t mean stuck. Activity, connection, and
        completion are tracked separately.
      </p>
    </>
  );
}
