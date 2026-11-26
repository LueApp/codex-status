import { useEffect, useRef, useState } from 'react';
import { selectRemoteMachine, clearRemoteBinding, type AuthState } from './transport.js';
import { remoteCodePattern, type RemoteStatus, type RemoteOwner } from '../shared/remote.js';
import { accountApi, type Account } from './remote-account.js';
import { remoteApiClient } from './api-client.js';
import { useApiClient } from './ApiContext.js';
export function RemoteConnect({
  onConnected,
  onConnectLocal,
  onOverview,
}: {
  onConnected: (auth: AuthState) => void;
  onConnectLocal?: () => void;
  onOverview?: () => void;
}) {
  const connectionAbort = useRef<AbortController | null>(null);
  const [account, setAccount] = useState<Account | null>(null),
    [error, setError] = useState(
      new URLSearchParams(location.search).get('signin') === 'failed'
        ? 'GitHub sign-in could not be completed. Try again or check the setup guide.'
        : '',
    ),
    [busy, setBusy] = useState(false),
    [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null),
    [code, setCode] = useState(''),
    [notice, setNotice] = useState('');
  const refresh = async () => {
    const status = await accountApi<{ configured: boolean; accountPairing?: boolean }>(
      '/remote/status',
    );
    setAccount(
      status.configured && 'accountPairing' in status && status.accountPairing
        ? await accountApi<Account>('/remote/account')
        : { configured: false, user: null, machines: [] },
    );
  };
  useEffect(() => {
    let mounted = true;
    const update = () => {
      if (mounted && !document.hidden) void refresh().catch(() => {});
    };
    update();
    const timer = setInterval(update, 15000);
    window.addEventListener('online', update);
    window.addEventListener('focus', update);
    window.addEventListener('pageshow', update);
    document.addEventListener('visibilitychange', update);
    return () => {
      mounted = false;
      connectionAbort.current?.abort();
      clearInterval(timer);
      window.removeEventListener('online', update);
      window.removeEventListener('focus', update);
      window.removeEventListener('pageshow', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, []);
  return (
    <section id="remote" className="connect-section remote-connect">
      <div>
        <span className="eyebrow">YOUR PC, WHEREVER YOU ARE</span>
        <h2>Remote control</h2>
        <p>
          Sign in to see your connected PCs. Open their dashboard from your phone or another
          computer, on any network.
        </p>
        <p>
          On each PC, install or start the service, then open{' '}
          <strong>Machines → Remote access</strong> and approve your account. Keep the PC awake and
          online.
        </p>
        <a href="/guide.html#remote-control">First-time remote setup →</a>
      </div>
      <div className="connect-form account-panel">
        {!account ? (
          <p>Checking account sign-in…</p>
        ) : !account.configured ? (
          <>
            <p>Account sign-in is not configured on this website yet.</p>
            <a href="/guide.html#remote-control">Website owner setup instructions</a>
          </>
        ) : !account.user ? (
          <>
            <p>Connect your own PCs with your GitHub account.</p>
            <a className="primary-button" href="/auth/github/start">
              Sign in with GitHub
            </a>
            <small>
              Uses your GitHub identity. Your Codex login and task files stay on your PC.
            </small>
          </>
        ) : (
          <>
            <p>
              Signed in as <strong>@{account.user.login}</strong>
            </p>
            <div className="remote-actions">
              {onOverview && account.machines.length > 0 && (
                <button className="primary-button" disabled={busy} onClick={onOverview}>
                  All PCs overview
                </button>
              )}
              <a className="primary-button" href="#setup" onClick={onConnectLocal}>
                Connect this PC
              </a>
              <button
                onClick={async () => {
                  try {
                    await accountApi('/auth/logout', {});
                    clearRemoteBinding();
                    setNotice('');
                    await refresh();
                  } catch (e) {
                    setError((e as Error).message);
                  }
                }}
                disabled={busy}
              >
                Sign out of account
              </button>
            </div>
            {account.machines.length === 0 ? (
              <p>
                No PCs connected yet. Start the service on your PC and approve pairing with this
                account.
              </p>
            ) : (
              <ul className="account-machines">
                {account.machines.map((machine) => (
                  <li key={machine.id}>
                    <div>
                      <strong>{machine.name}</strong>
                      <small>
                        {machine.online
                          ? 'Online'
                          : machine.statusUnknown
                            ? 'Connection not verified'
                            : 'Offline · keep the PC awake and its service running'}
                      </small>
                    </div>
                    {machine.bytesUsed !== undefined &&
                      machine.bytesLimit !== undefined &&
                      machine.bytesUsed >= machine.bytesLimit && (
                        <small>Daily transfer limit reached. Resets at midnight UTC.</small>
                      )}
                    {renaming?.id === machine.id && (
                      <form
                        className="machine-rename"
                        onSubmit={async (event) => {
                          event.preventDefault();
                          if (busy || !renaming.name.trim()) return;
                          setBusy(true);
                          setError('');
                          setNotice('');
                          try {
                            const renamed = await accountApi<{ id: string; name: string }>(
                              `/remote/machines/${machine.id}/rename`,
                              { name: renaming.name },
                            );
                            setAccount(
                              (current) =>
                                current && {
                                  ...current,
                                  machines: current.machines.map((item) =>
                                    item.id === renamed.id ? { ...item, name: renamed.name } : item,
                                  ),
                                },
                            );
                            setRenaming(null);
                            setNotice(`PC renamed to “${renamed.name}”.`);
                          } catch (cause) {
                            setError((cause as Error).message);
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        <label htmlFor={`machine-name-${machine.id}`}>PC name</label>
                        <input
                          id={`machine-name-${machine.id}`}
                          value={renaming.name}
                          onChange={(event) =>
                            setRenaming({ id: machine.id, name: event.target.value })
                          }
                          maxLength={100}
                          required
                          autoFocus
                          disabled={busy}
                        />
                        <div className="remote-actions">
                          <button
                            className="primary-button"
                            disabled={busy || !renaming.name.trim()}
                          >
                            Save name
                          </button>
                          <button type="button" disabled={busy} onClick={() => setRenaming(null)}>
                            Cancel
                          </button>
                        </div>
                      </form>
                    )}
                    <div className="remote-actions">
                      <button
                        className="primary-button"
                        disabled={busy || !machine.online}
                        onClick={async () => {
                          setBusy(true);
                          setError('');
                          const abort = new AbortController();
                          connectionAbort.current = abort;
                          try {
                            const auth = await remoteApiClient(
                              location.origin,
                              machine.id,
                              undefined,
                              abort.signal,
                            ).api<AuthState>('/api/auth');
                            abort.signal.throwIfAborted();
                            if (!auth.authenticated || !auth.remote)
                              throw new Error('The machine connection could not be verified.');
                            selectRemoteMachine(machine.id);
                            onConnected(auth);
                          } catch (e) {
                            setError((e as Error).message);
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        Open {machine.name}
                      </button>
                      <button
                        disabled={busy}
                        onClick={() => {
                          setError('');
                          setNotice('');
                          setRenaming({ id: machine.id, name: machine.name });
                        }}
                      >
                        Rename {machine.name}
                      </button>
                      <button
                        disabled={busy}
                        onClick={async () => {
                          setBusy(true);
                          setError('');
                          try {
                            await accountApi(`/remote/machines/${machine.id}/revoke`, {});
                            await refresh();
                            setNotice(
                              'Remote access removed. Already started Codex tasks keep running.',
                            );
                          } catch (e) {
                            setError((e as Error).message);
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        Disconnect {machine.name}
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            <details className="pair-code-entry">
              <summary>Pair using a code from your PC</summary>
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  setBusy(true);
                  setError('');
                  try {
                    const value = code.trim();
                    if (!remoteCodePattern.test(value))
                      throw new Error('Enter the temporary pairing code shown on the PC.');
                    const result = await accountApi<{ name: string }>('/remote/enrollment/claim', {
                      code: value,
                    });
                    setCode('');
                    setNotice(
                      `Return to ${result.name} and approve @${account.user!.login}. Remote control starts only after that approval.`,
                    );
                    await refresh();
                  } catch (e) {
                    setError((e as Error).message);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                <label htmlFor="pair-code">PC pairing code</label>
                <input
                  id="pair-code"
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  autoComplete="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  maxLength={13}
                  placeholder="ABC123-DEF456"
                  required
                />
                <button className="primary-button" disabled={busy}>
                  Request pairing
                </button>
              </form>
            </details>
          </>
        )}
        {notice && <p role="status">{notice}</p>}
        {error && (
          <p className="warning" role="alert">
            {error}
          </p>
        )}
      </div>
    </section>
  );
}

export function RemotePanel({
  supported = true,
  onChanged,
}: {
  supported?: boolean;
  onChanged?: () => void;
}) {
  const { api } = useApiClient();
  const [status, setStatus] = useState<RemoteStatus | null>(null),
    [url, setUrl] = useState('https://codex-status.lue-app.com'),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!supported) return;
    let mounted = true;
    const update = () =>
      api<RemoteStatus>('/api/remote-control')
        .then((s) => {
          if (mounted) {
            setStatus(s);
            setNow(Date.now());
          }
        })
        .catch(() => {
          if (mounted)
            setError('Cannot read remote access settings. Reconnect to the local service.');
        });
    void update();
    const timer = setInterval(() => {
      if (!document.hidden) void update();
    }, 5000);
    return () => {
      mounted = false;
      clearInterval(timer);
    };
  }, [supported]);
  const disable = async () => {
    setBusy(true);
    setError('');
    try {
      setStatus(await api<RemoteStatus>('/api/remote-control/disable', { method: 'POST' }));
      onChanged?.();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const p = status?.pairing;
  return (
    <article className="info-card remote-panel">
      <h2>Remote access</h2>
      <p>Connect this PC to your account, then open its dashboard from your phone.</p>
      {!supported ? (
        <p>Update this PC’s Codex Status service to use account pairing.</p>
      ) : !status ? (
        <p>Loading remote settings…</p>
      ) : status.enabled ? (
        <>
          <p>
            <strong>
              {status.state === 'connected'
                ? 'Connected to the relay'
                : status.state === 'revoked'
                  ? 'Remote access was revoked'
                  : 'Reconnecting to the relay…'}
            </strong>
          </p>
          <p>
            Linked to <strong>@{status.owner?.login}</strong>. On your phone, open{' '}
            <a href={status.relayUrl} target="_blank" rel="noreferrer">
              {status.relayUrl}
            </a>
            , sign in with the same GitHub account, and select this PC.
          </p>
          {status.lastDisconnect && (
            <small>
              Last disconnect · {new Date(status.lastDisconnect.at).toLocaleString()} ·{' '}
              {status.lastDisconnect.reason} ({status.lastDisconnect.code})
            </small>
          )}
          {status.state === 'connected' && status.connectedAt && (
            <small>Connected since {new Date(status.connectedAt).toLocaleString()}</small>
          )}
          <button disabled={busy} onClick={disable}>
            Disable remote access
          </button>
          <small>
            Disabling access disconnects remote browsers. Already started Codex tasks keep running.
          </small>
        </>
      ) : p ? (
        <>
          {p.expiresAt <= now && p.status !== 'approved' ? (
            <p>Pairing expired. Cancel it and start a new request.</p>
          ) : p.owner ? (
            <>
              <p>
                Account requesting access: <strong>@{p.owner.login}</strong>
              </p>
              <p>
                Website: <strong>{status.relayUrl}</strong>
              </p>
              <small>GitHub account ID: {p.owner.id.replace('github:', '')}</small>
              <p>
                Approving lets this account view sessions and run Codex on this PC. Confirm that
                this is your account.
              </p>
              <button
                className="primary-button"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setError('');
                  try {
                    setStatus(
                      await api<RemoteStatus>('/api/remote-control/pair/confirm', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ pairId: p.id, ownerId: p.owner!.id }),
                        signal: AbortSignal.timeout(25000),
                      }),
                    );
                    onChanged?.();
                  } catch (e) {
                    setError((e as Error).message);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Approve @{p.owner.login}
              </button>
            </>
          ) : (
            <>
              <p>
                Sign in at{' '}
                <a href={`${status.relayUrl}/#remote`} target="_blank" rel="noreferrer">
                  {status.relayUrl}
                </a>
                , choose <strong>Pair using a code from your PC</strong>, and enter:
              </p>
              <label htmlFor="local-pair-code">Temporary pairing code</label>
              <input id="local-pair-code" value={p.code} readOnly autoComplete="off" />
              <button
                onClick={() =>
                  navigator.clipboard
                    .writeText(p.code)
                    .catch(() => setError('Select and copy the code above.'))
                }
              >
                Copy pairing code
              </button>
              <p>
                This request expires in ten minutes. Return here to approve the account after
                claiming the code.
              </p>
            </>
          )}
          <div className="remote-actions">
            {status.lastDisconnect && (
              <small>
                Last disconnect · {new Date(status.lastDisconnect.at).toLocaleString()} ·{' '}
                {status.lastDisconnect.reason} ({status.lastDisconnect.code})
              </small>
            )}
            {status.state === 'connected' && status.connectedAt && (
              <small>Connected since {new Date(status.connectedAt).toLocaleString()}</small>
            )}
            <button disabled={busy} onClick={disable}>
              Cancel pairing
            </button>
          </div>
        </>
      ) : (
        <form
          className="remote-setup"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setError('');
            try {
              const next = await api<RemoteStatus>('/api/remote-control/pair/start', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ relayUrl: url.trim() }),
                signal: AbortSignal.timeout(15000),
              });
              setStatus(next);
              // A signed-in browser on the public site can claim its own request immediately.
              // Enabling control still requires the explicit local account confirmation above.
              if (next.pairing && next.relayUrl === location.origin) {
                const a = await accountApi<Account>('/remote/account');
                if (a.user) {
                  await accountApi('/remote/enrollment/claim', { code: next.pairing.code });
                  setStatus(await api<RemoteStatus>('/api/remote-control'));
                }
              }
            } catch (e) {
              setError((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          {status.migrationRequired && (
            <p>
              Old shared-key access is disabled. Pair this PC with your account to reconnect; your
              task history is preserved.
            </p>
          )}
          <label>
            Relay website
            <input type="url" value={url} onChange={(e) => setUrl(e.target.value)} required />
          </label>
          <p>
            Sign in on the website first for automatic pairing. You can also use a temporary code.
            You will approve the account here before it gains access.
          </p>
          <p>
            Dashboard traffic passes through the website’s Cloudflare relay over encrypted
            connections. The relay can read that traffic. Task history and Codex credentials stay on
            this PC.
          </p>
          <button className="primary-button" disabled={busy}>
            Connect this PC to my account
          </button>
        </form>
      )}
      {(error || status?.error) && (
        <p className="warning" role="alert">
          {error || status?.error}
        </p>
      )}
    </article>
  );
}
