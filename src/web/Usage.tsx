import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { UsageAccount, UsageSettings, UsageSnapshot } from '../shared/usage.js';
import { useApiClient } from './ApiContext.js';

function timestamp(value: number) {
  return new Date(value * 1000).toLocaleString();
}
function windowName(minutes: number | null, id: string) {
  if (!minutes) return id;
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}
function until(value: number, now: number) {
  const mins = Math.ceil((value - now) / 60);
  if (mins <= 0) return 'due';
  if (mins < 60) return `in ${mins}m`;
  if (mins < 1440) return `in ${Math.floor(mins / 60)}h ${mins % 60}m`;
  return `in ${Math.floor(mins / 1440)}d ${Math.floor((mins % 1440) / 60)}h`;
}

const resetMessages: Record<string, string> = {
  received: 'Reset chance received',
  reset: 'Allowance reset',
  alreadyRedeemed: 'Reset already used',
  nothingToReset: 'No eligible usage to reset',
  noCredit: 'Reset chance unavailable',
  failed: 'Reset attempt failed',
  unavailable: 'No eligible reset chance',
};

function AccountReading({
  account,
  low,
  now,
}: {
  account: UsageAccount;
  low: number;
  now: number;
}) {
  const available =
    account.resetCredits?.credits?.filter((credit) => credit.status === 'available') ?? [];
  return (
    <>
      <header>
        <h3>{account.alias}</h3>
        <span className="muted">
          {account.refreshing
            ? 'Refreshing…'
            : account.lastSuccessAt === null
              ? 'Awaiting reading'
              : account.stale
                ? 'Stale reading'
                : 'Last reading'}
          {account.lastSuccessAt !== null && <> · {timestamp(account.lastSuccessAt)}</>}
        </span>
      </header>
      {account.message && <p className="warning">{account.message}</p>}
      {account.buckets.map((bucket) => (
        <div className="usage-bucket" key={bucket.id}>
          <h4>
            {bucket.name || bucket.id} {bucket.planType && <small>{bucket.planType}</small>}
          </h4>
          {bucket.windows.length === 0 && <p>No quota windows reported.</p>}
          {bucket.windows.map((w) => (
            <div className="usage-window" key={w.id}>
              <div>
                <strong title={w.id}>{windowName(w.windowDurationMins, w.id)}</strong>
                <span
                  className={
                    w.remainingPercent !== null && w.remainingPercent <= low ? 'warning' : ''
                  }
                >
                  {w.remainingPercent === null
                    ? 'Remaining unknown'
                    : `${w.remainingPercent}% left`}
                </span>
              </div>
              {w.remainingPercent !== null && (
                <progress
                  value={w.remainingPercent}
                  max={100}
                  aria-label={`${bucket.name} ${windowName(w.windowDurationMins, w.id)} remaining`}
                />
              )}
              <small>
                {w.resetsAt === null ? (
                  'Reset time unknown'
                ) : (
                  <>
                    Reset {until(w.resetsAt, now)} · {timestamp(w.resetsAt)}
                  </>
                )}
              </small>
            </div>
          ))}
        </div>
      ))}
      <div className="usage-credits">
        <strong>Reset chances</strong> · {account.resetCredits?.availableCount ?? 'Unknown'}
        {available.map((credit) => (
          <small key={credit.id}>
            {!credit.expiryKnown
              ? 'Expiry unknown'
              : credit.expiresAt === null
                ? 'No expiry'
                : `Expires ${until(credit.expiresAt, now)} · ${timestamp(credit.expiresAt)}`}
          </small>
        ))}
        {account.resetCredits && available.length < account.resetCredits.availableCount && (
          <small>Some expiry details are unavailable.</small>
        )}
        {account.resetActivity && (
          <small>
            {resetMessages[account.resetActivity.kind] ?? 'Reset activity'} ·{' '}
            {timestamp(account.resetActivity.at)}
          </small>
        )}
        {account.resetAutomationError && (
          <p className="warning">Check private reset storage on the service machine.</p>
        )}
      </div>
    </>
  );
}

type Change = (path: string, data: object) => Promise<boolean>;
const fields = {
  pollIntervalSeconds: 'Polling interval (seconds)',
  staleAfterSeconds: 'Mark stale after (seconds)',
  lowAllowancePercent: 'Low allowance warning (%)',
  timeoutSeconds: 'Request timeout (seconds)',
  manualCooldownSeconds: 'Refresh cooldown (seconds)',
  retryBaseSeconds: 'Initial retry delay (seconds)',
  retryMaxSeconds: 'Maximum retry delay (seconds)',
};
function Preferences({
  settings,
  busy,
  change,
}: {
  settings: UsageSettings;
  busy: boolean;
  change: Change;
}) {
  const save = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const values = new FormData(e.currentTarget);
    void change('settings', {
      ...Object.fromEntries(Object.keys(fields).map((key) => [key, Number(values.get(key))])),
      autoUseResetCredits: values.has('autoUseResetCredits'),
    });
  };
  return (
    <details className="usage-settings">
      <summary>Polling and reset settings</summary>
      <form onSubmit={save}>
        {Object.entries(fields).map(([key, label]) => (
          <label key={key}>
            {label}
            <input
              type="number"
              name={key}
              required
              min={key === 'lowAllowancePercent' ? 0 : key === 'pollIntervalSeconds' ? 10 : 1}
              defaultValue={settings[key as keyof typeof fields]}
            />
          </label>
        ))}
        <label className="usage-check">
          <input
            type="checkbox"
            name="autoUseResetCredits"
            defaultChecked={settings.autoUseResetCredits}
          />{' '}
          Automatically use eligible reset chances for added accounts five minutes before expiry
        </label>
        <button disabled={busy}>Save settings</button>
      </form>
    </details>
  );
}
function AccountControls({
  account,
  busy,
  loginActive,
  change,
}: {
  account: UsageAccount;
  busy: boolean;
  loginActive: boolean;
  change: Change;
}) {
  const [confirm, setConfirm] = useState<'remove' | 'reset' | null>(null);
  return (
    <div className="usage-controls">
      <button
        disabled={busy || loginActive || account.refreshing}
        onClick={() => void change('login', { accountId: account.id })}
      >
        Sign in
      </button>
      <button disabled={!account.canReset || busy} onClick={() => setConfirm('reset')}>
        Use reset
      </button>
      <details>
        <summary>Manage account</summary>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void change('accounts/' + account.id, {
              action: 'rename',
              alias: new FormData(e.currentTarget).get('alias'),
            });
          }}
        >
          <label>
            Account name <input name="alias" maxLength={80} defaultValue={account.alias} required />
          </label>
          <button disabled={busy}>Rename</button>
          <button type="button" disabled={busy} onClick={() => setConfirm('remove')}>
            Remove
          </button>
        </form>
      </details>
      {confirm && (
        <div className="usage-confirm">
          {confirm === 'remove'
            ? `Stop monitoring ${account.alias}? Its saved login stays on this machine.`
            : `Use the earliest eligible reset chance for ${account.alias} now?`}
          <button
            disabled={busy}
            onClick={async () => {
              const ok = await (confirm === 'remove'
                ? change('accounts/' + account.id, { action: 'remove' })
                : change('reset', { accountId: account.id }));
              if (ok) setConfirm(null);
            }}
          >
            Confirm {confirm}
          </button>
          <button onClick={() => setConfirm(null)}>Cancel</button>
        </div>
      )}
    </div>
  );
}

export function Usage({ manage }: { manage: boolean }) {
  const { api, isLocalConnection } = useApiClient();
  const [state, setState] = useState<UsageSnapshot>();
  const [readError, setReadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [widgetMessage, setWidgetMessage] = useState('');
  const [alias, setAlias] = useState('');
  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let pending = false;
    async function poll() {
      clearTimeout(timer);
      if (abort.signal.aborted || document.hidden || pending) return;
      pending = true;
      let delay = manage ? 5000 : 30000;
      try {
        const value = await api<UsageSnapshot>('/api/usage', {
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15000)]),
        });
        if (abort.signal.aborted) return;
        setState(value);
        setReadError('');
        if (value.login && ['pending', 'starting'].includes(value.login.status)) delay = 2000;
      } catch (error) {
        if (!abort.signal.aborted) setReadError((error as Error).message);
      } finally {
        pending = false;
        if (!abort.signal.aborted && !document.hidden) timer = setTimeout(poll, delay);
      }
    }
    void poll();
    document.addEventListener('visibilitychange', poll);
    return () => {
      abort.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [api, manage, revision]);
  const change: Change = async (path, data) => {
    setBusy(true);
    setActionError('');
    try {
      await api('/api/usage/' + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
      return true;
    } catch (error) {
      setActionError((error as Error).message);
      return false;
    } finally {
      setBusy(false);
      setRevision((value) => value + 1);
    }
  };
  async function configureWidget(action: 'enable' | 'disable') {
    setBusy(true);
    setWidgetMessage(
      action === 'enable'
        ? 'Opening the mini ball on the service machine…'
        : 'Closing the mini ball…',
    );
    try {
      const result = await api<{ message: string }>('/api/usage/widget', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
        signal: AbortSignal.timeout(30000),
      });
      setWidgetMessage(result.message);
    } catch (error) {
      setWidgetMessage((error as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const login = state?.login;
  const loginActive = !!login && ['starting', 'pending'].includes(login.status);
  const controls = manage && !readError;
  return (
    <div className="usage-page">
      {readError && (
        <div className="banner warning" role="alert">
          Usage readings unavailable. {readError}{' '}
          <button onClick={() => setRevision((v) => v + 1)}>Retry</button>
        </div>
      )}
      {actionError && (
        <div className="banner warning" role="alert">
          {actionError}
        </div>
      )}
      {!state && !readError && <p role="status">Loading account usage…</p>}
      {state && (
        <>
          {!!(state.watch.warning || state.watch.port) && (
            <section>
              <h2>Usage Watch accounts</h2>
              <p className="muted">
                Saved readings from the existing watcher on this machine.{' '}
                {isLocalConnection() && state.watch.port && (
                  <a
                    href={`http://127.0.0.1:${state.watch.port}/`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Open Usage Watch
                  </a>
                )}
              </p>
              {state.watch.warning && <p className="warning">{state.watch.warning}</p>}
              {!state.watch.accounts.length && state.watch.port && (
                <p>No accounts configured in Usage Watch.</p>
              )}
              <div className="usage-grid">
                {state.watch.accounts.map((account) => (
                  <article className="info-card" key={account.id}>
                    <AccountReading
                      account={account}
                      low={state.watch.lowAllowancePercent}
                      now={state.serverTime}
                    />
                  </article>
                ))}
              </div>
            </section>
          )}
          <section>
            <h2>Codex Status accounts</h2>
            {manage && (
              <form
                className="usage-add"
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (await change('accounts', { alias: alias.trim() })) setAlias('');
                }}
              >
                <label>
                  Additional account name{' '}
                  <input
                    value={alias}
                    onChange={(e) => setAlias(e.target.value)}
                    maxLength={80}
                    required
                    placeholder="e.g. Personal"
                  />
                </label>
                <button disabled={busy || !alias.trim() || !controls}>Add account</button>
              </form>
            )}
            {state.accounts.length === 0 && (
              <p>
                {manage
                  ? 'Add an account and sign in with ChatGPT to monitor its allowance here.'
                  : 'Use a direct machine connection to add accounts.'}
              </p>
            )}
            {state.paused && <p role="status">Codex Status polling is paused.</p>}
            {controls && state.accounts.length > 0 && (
              <div className="usage-controls">
                <button
                  disabled={busy || state.paused || state.manualAvailableAt > state.serverTime}
                  onClick={() => void change('refresh', {})}
                >
                  Refresh usage
                </button>
                <button
                  disabled={busy}
                  onClick={() => void change('pause', { paused: !state.paused })}
                >
                  {state.paused ? 'Resume' : 'Pause'} polling
                </button>
              </div>
            )}
            {controls && login && login.status !== 'idle' && (
              <div className="usage-login" role="status">
                <strong>
                  Sign-in ·{' '}
                  {state.accounts.find((a) => a.id === login.accountId)?.alias ?? 'Account'}
                </strong>
                <p>
                  {login.message ||
                    (login.status === 'pending'
                      ? 'Enter this device code on the ChatGPT sign-in page.'
                      : `Sign-in ${login.status}.`)}
                </p>
                {login.status === 'pending' && (
                  <>
                    <code>{login.userCode}</code>{' '}
                    <a href={login.verificationUrl} target="_blank" rel="noreferrer">
                      Open ChatGPT sign-in
                    </a>
                  </>
                )}
                {loginActive && (
                  <button
                    disabled={busy}
                    onClick={() => void change('login', { action: 'cancel' })}
                  >
                    Cancel sign-in
                  </button>
                )}
              </div>
            )}
            <div className="usage-grid">
              {state.accounts.map((account) => (
                <article className="info-card" key={account.id}>
                  <AccountReading
                    account={account}
                    low={state.settings.lowAllowancePercent}
                    now={state.serverTime}
                  />
                  {controls && account.source !== 'machine' && (
                    <AccountControls
                      key={account.alias}
                      account={account}
                      busy={busy}
                      loginActive={loginActive}
                      change={change}
                    />
                  )}
                </article>
              ))}
            </div>
            {controls && state.desktopWidget && (
              <details className="usage-settings">
                <summary>Linux desktop mini ball</summary>
                <p>
                  Show account allowances and reset reminders on this machine’s desktop. Requires
                  PyQt6.
                </p>
                <div className="usage-controls">
                  <button disabled={busy} onClick={() => void configureWidget('enable')}>
                    Enable mini ball
                  </button>
                  <button disabled={busy} onClick={() => void configureWidget('disable')}>
                    Disable mini ball
                  </button>
                </div>
                {widgetMessage && <p role="status">{widgetMessage}</p>}
              </details>
            )}
            {controls && (
              <Preferences
                key={JSON.stringify(state.settings)}
                settings={state.settings}
                busy={busy}
                change={change}
              />
            )}
          </section>
        </>
      )}
    </div>
  );
}
