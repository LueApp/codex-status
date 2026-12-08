import type { ComponentProps, ReactNode } from 'react';
import { ServiceUpdates, type UpdateTarget } from './ServiceUpdate.js';
import { Icon } from './TaskViews.js';
import { WorkspaceSwitcher } from './WorkspaceSwitcher.js';

const sections = {
  tasks: [
    'grid',
    'Overview',
    'Your work, in view.',
    'The big picture, without the terminal noise.',
  ],
  sessions: [
    'terminal',
    'Sessions',
    'All your Codex sessions.',
    'Browse saved conversations across every connected machine.',
  ],
  usage: ['pulse', 'Usage', 'Account usage', 'Subscription allowance and reset times.'],
  machines: [
    'machine',
    'Machines',
    'Every machine, connected.',
    'Collector connectivity is independent of task activity.',
  ],
  guide: [
    'book',
    'Connection guide',
    'Bring your tasks into view.',
    'Launch locally. Follow along from anywhere.',
  ],
};

export type DashboardSection = keyof typeof sections;

export function Dashboard({
  section,
  onSection,
  workspace,
  workspaceName,
  taskCount,
  canExecute,
  canViewUsage,
  feedState,
  feedLabel,
  now,
  focusReading,
  onFocusReadingChange,
  notifications,
  updateTargets,
  actions,
  footerAction,
  children,
}: {
  section: DashboardSection;
  onSection: (section: DashboardSection) => void;
  workspace: ComponentProps<typeof WorkspaceSwitcher>;
  workspaceName: string;
  taskCount: number;
  canExecute: boolean;
  canViewUsage: boolean;
  feedState: string;
  feedLabel: string;
  now: number;
  focusReading: boolean;
  onFocusReadingChange: (value: boolean) => void;
  notifications: ReactNode;
  updateTargets: UpdateTarget[];
  actions: ReactNode;
  footerAction?: ReactNode;
  children: ReactNode;
}) {
  const [, label, heading, description] = sections[section];
  return (
    <div className={`app-shell${focusReading ? ' focus-reading' : ''}`}>
      <aside className="sidebar">
        <a
          className="brand"
          href="/"
          aria-label="Codex Status home"
          onClick={(event) => {
            event.preventDefault();
            onSection('tasks');
          }}
        >
          <span className="brand-mark">
            <Icon name="pulse" />
          </span>
          codex<span className="brand-light">status</span>
        </a>
        <div className="workspace-label">PERSONAL WORKSPACE</div>
        <nav>
          {(Object.keys(sections) as DashboardSection[])
            .filter((key) => key !== 'usage' || canViewUsage)
            .map((key) => {
              const [icon, name] = sections[key];
              return (
                <button
                  key={key}
                  title={name}
                  className={section === key ? 'nav-active' : ''}
                  onClick={() => onSection(key)}
                >
                  <Icon name={icon} size={18} />
                  {name}
                  {key === 'tasks' && <span className="nav-count">{taskCount}</span>}
                </button>
              );
            })}
        </nav>
        <div className="sidebar-note">
          <div className="note-icon">
            <Icon name="pulse" />
          </div>
          <strong>
            Less noise.
            <br />
            More perspective.
          </strong>
          <p>Your task summaries stay in place as the details arrive.</p>
        </div>
        <div className="sidebar-bottom">
          <span className="avatar">P</span>
          <div>
            Personal dashboard
            <small>{canExecute ? 'Exec tasks & monitoring' : 'Monitoring only'}</small>
          </div>
        </div>
      </aside>
      <div className="main-shell">
        <header className="topbar">
          <div className="breadcrumb">
            <WorkspaceSwitcher {...workspace} />
            <span>/</span>
            <strong>{label}</strong>
          </div>
          <span className={`feed-status ${feedState}`} role="status">
            <span className="dot" />
            {feedLabel}
          </span>
        </header>
        <main>
          <details className="reading-settings">
            <summary>Reading preferences</summary>
            <label>
              <input
                type="checkbox"
                checked={focusReading}
                onChange={(event) => onFocusReadingChange(event.target.checked)}
              />
              Focus reading for responses
            </label>
            <small>
              Clearer text, spacing, and existing emphasis in Codex responses. Saved in this
              browser.
            </small>
          </details>
          {notifications}
          <ServiceUpdates targets={updateTargets} />
          <div className="page-heading">
            <div>
              <div className="eyebrow">CODEX AT A GLANCE</div>
              <h1>{heading}</h1>
              <p>{description}</p>
            </div>
            {actions && <div className="page-actions">{actions}</div>}
            <div className="date-label">
              {new Date(now).toLocaleDateString(undefined, {
                weekday: 'short',
                month: 'short',
                day: 'numeric',
              })}
              <span>{workspaceName}</span>
            </div>
          </div>
          {children}
          {section === 'guide' && <ConnectionGuide />}
        </main>
        <footer className="page-footer">
          <span>
            <span className="tiny-brand">⌁</span> codex status
          </span>
          <span>Built for a little more clarity.</span>
          {footerAction}
        </footer>
      </div>
    </div>
  );
}

function ConnectionGuide() {
  return (
    <div className="guide">
      <article className="info-card">
        <span className="step-number">01</span>
        <h2>Connect a machine</h2>
        <p>
          Configure its backend address and unique collector credentials in{' '}
          <code>.collector.env</code>. Keep this file private.
        </p>
        <pre>npm run collector -- daemon</pre>
      </article>
      <article className="info-card">
        <span className="step-number">02</span>
        <h2>Launch a monitored task</h2>
        <p>
          Submit a one-prompt new or resumed Codex exec run here, or launch it from the machine’s
          terminal.
        </p>
        <pre>
          {
            'npm run collector -- new --prompt-file task.txt -- --dangerously-bypass-approvals-and-sandbox\n\nnpm run collector -- resume SESSION_ID --prompt-file follow-up.txt -- --dangerously-bypass-approvals-and-sandbox'
          }
        </pre>
      </article>
      <article className="info-card">
        <span className="step-number">03</span>
        <h2>Follow the progress here</h2>
        <p>
          Open a task for messages, reported milestones, commands, file changes, and errors.
          Execution and decisions stay on the Codex machine.
        </p>
        <p>
          Wrapped new and resumed sessions stream live updates. The Sessions page also lists saved
          CLI, IDE, exec and archived sessions. Viewing stored history never resumes a session. A
          finished turn still waits for outcome review.
        </p>
        <p>
          See the project README for setup, local reports, privacy controls, and Cloudflare
          deployment.
        </p>
      </article>
    </div>
  );
}
