import { useEffect, useState } from 'react';
import { api, clearSession, clearRemoteBinding, setTarget, type AuthState } from './transport.js';
import { remoteCodePattern, type RemoteStatus } from '../shared/remote.js';

export function RemoteConnect({ onConnected }: { onConnected: (auth: AuthState) => void }) {
  const [code, setCode] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const [paired, setPaired] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    void fetch('/remote/status', { cache: 'no-store', signal: abort.signal })
      .then((r) => r.json())
      .then((s) => {
        setPaired(!!s.paired);
        if (s.paired && !s.online)
          setError(
            'Your paired PC is offline. Keep it awake with Codex Status running, then reconnect.',
          );
      })
      .catch(() => {});
    return () => abort.abort();
  }, []);
  return (
    <section id="remote" className="connect-section remote-connect">
      <div>
        <span className="eyebrow">YOUR PC, WHEREVER YOU ARE</span>
        <h2>Remote control</h2>
        <p>
          On your phone or another computer? Enter your PC’s connection code to open its dashboard
          over the internet.
        </p>
        <p>
          Before leaving your PC, connect locally and open <strong>Machines → Remote access</strong>{' '}
          to enable it and copy the code. Keep the PC awake with Codex Status running.
        </p>
        <a href="/guide.html#remote-control">First-time remote setup →</a>
      </div>
      <form
        className="connect-form"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          try {
            const value = code.trim();
            if (!paired || value) {
              if (!remoteCodePattern.test(value))
                throw new Error('Paste the full connection code copied from your PC.');
              // Pairing uses this website, never the saved address of a LAN machine.
              const response = await fetch('/remote/pair', {
                method: 'POST',
                credentials: 'same-origin',
                cache: 'no-store',
                signal: AbortSignal.timeout(15000),
                headers: { 'Content-Type': 'application/json', 'X-Codex-Status': '1' },
                body: JSON.stringify({ code: value }),
              });
              const result = await response.json().catch(() => null);
              if (!result)
                throw new Error(
                  'Remote control is not configured on this website yet. See the setup guide.',
                );
              if (!response.ok) throw new Error(result.error ?? 'Could not connect.');
              setCode('');
              setPaired(true);
              setTarget(location.origin);
              clearRemoteBinding();
              clearSession();
              if (!result.online)
                throw new Error(
                  'Code accepted, but your PC is offline. Keep it awake with Codex Status running, then refresh this page.',
                );
            }
            setTarget(location.origin);
            clearRemoteBinding();
            clearSession();
            const auth = await api<AuthState>('/api/auth');
            if (!auth.authenticated || !auth.remote)
              throw new Error('The remote connection could not be verified.');
            onConnected(auth);
          } catch (cause) {
            setError((cause as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <label htmlFor="remote-code">PC connection code</label>
        <input
          id="remote-code"
          type="password"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={code}
          onChange={(e) => setCode(e.target.value)}
          placeholder={
            paired ? 'Leave empty to reconnect, or paste another PC’s code' : 'Paste your PC’s code'
          }
          required={!paired}
          maxLength={80}
        />
        <button className="primary-button" disabled={busy}>
          {busy ? 'Connecting…' : paired && !code ? 'Reconnect to PC' : 'Connect remotely'}
        </button>
        {error && (
          <p className="warning" role="alert">
            {error}
          </p>
        )}
        <small>
          The code gives access to run Codex on that PC. Keep it private. This browser stays signed
          in for up to 12 hours.
        </small>
      </form>
    </section>
  );
}

export function RemotePanel() {
  const [status, setStatus] = useState<RemoteStatus | null>(null),
    [url, setUrl] = useState('https://codex-status.lue-app.com');
  const [key, setKey] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false),
    [reveal, setReveal] = useState(false),
    [copied, setCopied] = useState(false);
  useEffect(() => {
    let stopped = false;
    const update = () =>
      api<RemoteStatus>('/api/remote-control')
        .then((s) => {
          if (!stopped) setStatus(s);
        })
        .catch(() => {
          if (!stopped)
            setError('Cannot read remote access settings. Reconnect to this PC and try again.');
        });
    void update();
    const timer = setInterval(update, 5000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, []);
  return (
    <article className="info-card remote-panel">
      <h2>Remote access</h2>
      <p>Connect from your phone using a private code, even on another network.</p>
      {status?.enabled ? (
        <>
          <p role="status">
            <strong>
              {status.state === 'connected' ? 'Connected to the relay' : 'Connecting to the relay…'}
            </strong>
          </p>
          <p>
            Open{' '}
            <a href={status.relayUrl} target="_blank" rel="noreferrer">
              {status.relayUrl}
            </a>{' '}
            on your phone, choose Remote control, and enter this code.
          </p>
          <label htmlFor="pc-code">Connection code</label>
          <input
            id="pc-code"
            type={reveal ? 'text' : 'password'}
            readOnly
            value={status.code ?? ''}
            autoComplete="off"
          />
          <div className="remote-actions">
            <button
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(status.code!);
                  setCopied(true);
                } catch {
                  setReveal(true);
                  setError('Copy is unavailable in this browser. Select and copy the code above.');
                }
              }}
            >
              {copied ? 'Copied' : 'Copy code'}
            </button>
            <button onClick={() => setReveal(!reveal)}>{reveal ? 'Hide code' : 'Show code'}</button>
            <button
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setError('');
                try {
                  setStatus(
                    await api<RemoteStatus>('/api/remote-control/disable', { method: 'POST' }),
                  );
                  setReveal(false);
                  setCopied(false);
                } catch (e) {
                  setError((e as Error).message);
                } finally {
                  setBusy(false);
                }
              }}
            >
              Disable remote access
            </button>
          </div>
          <small>
            Keep this code private: anyone with it can run Codex on this PC. Disabling access
            disconnects all remote browsers. Tasks already started keep running.
          </small>
        </>
      ) : status ? (
        <form
          className="remote-setup"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setError('');
            const enrollmentKey = key;
            setKey('');
            try {
              setStatus(
                await api<RemoteStatus>('/api/remote-control/enable', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ relayUrl: url.trim(), enrollmentKey }),
                  signal: AbortSignal.timeout(20000),
                }),
              );
            } catch (cause) {
              setError((cause as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          <label>
            Relay website
            <input type="url" value={url} onChange={(e) => setUrl(e.target.value)} required />
          </label>
          <label>
            Enrollment key
            <input
              type="password"
              autoComplete="off"
              value={key}
              onChange={(e) => setKey(e.target.value)}
              minLength={32}
              maxLength={512}
              required
            />
          </label>
          <small>
            One-time setup: use the enrollment key configured by the website owner in Cloudflare. It
            is not saved on this PC.{' '}
            <a
              href="https://codex-status.lue-app.com/guide.html#remote-control"
              target="_blank"
              rel="noreferrer"
            >
              Setup guide
            </a>
          </small>
          <p>
            Remote control sends dashboard traffic through the website’s Cloudflare relay using
            encrypted connections. The relay can read that traffic. Task history stays on this PC.
          </p>
          <button className="primary-button" disabled={busy}>
            {busy ? 'Enabling…' : 'Enable remote access'}
          </button>
        </form>
      ) : (
        <p>Loading remote settings…</p>
      )}
      {(error || status?.error) && (
        <p className="warning" role="alert">
          {error || status?.error}
        </p>
      )}
    </article>
  );
}
