import { useEffect, useRef, useState } from 'react';
import {
  api,
  setTarget,
  setSession,
  savedConnections,
  rememberConnection,
  target,
  type AuthState,
} from './transport.js';
import { beginSetup, bridgeRequest, shellQuote } from './web2local.js';
import { RemoteConnect } from './RemoteControl.js';

export function Landing({
  initialAddress,
  onConnected,
  onBack,
  onOverview,
}: {
  initialAddress?: string;
  onConnected: (auth: AuthState, remoteSetup?: boolean) => void;
  onBack?: () => void;
  onOverview?: () => void;
}) {
  const [address, setAddress] = useState(
    initialAddress ?? savedConnections()[0]?.address ?? 'http://127.0.0.1:4310',
  );
  const [password, setPassword] = useState(''),
    [bridge, setBridge] = useState<'checking' | 'ready' | 'missing'>('checking');
  const [remoteSetup, setRemoteSetup] = useState(false);
  const [bridgePort, setBridgePort] = useState(7878),
    [servicePort, setServicePort] = useState(4310);
  const [errorArea, setErrorArea] = useState<'setup' | 'connect'>('setup');
  const [busy, setBusy] = useState(false),
    [status, setStatus] = useState(''),
    [error, setError] = useState(''),
    [log, setLog] = useState('');
  const abort = useRef<AbortController | null>(null);
  const check = async () => {
    setBridge('checking');
    try {
      await bridgeRequest(bridgePort, '/status');
      setBridge('ready');
    } catch {
      setBridge('missing');
    }
  };
  useEffect(() => {
    void check();
    if (location.hash === '#remote')
      requestAnimationFrame(() => document.getElementById('remote')?.scrollIntoView());
    return () => abort.current?.abort();
  }, []);
  const connected = (auth: AuthState) => {
    rememberConnection(target(), auth.machine ?? '');
    onConnected(auth, remoteSetup);
  };
  const setup = async (mode: 'install' | 'start' | 'download') => {
    if (busy) return;
    setErrorArea('setup');
    setBusy(true);
    setError('');
    setLog('');
    abort.current = new AbortController();
    setAddress(`http://127.0.0.1:${servicePort}`);
    try {
      await beginSetup({
        mode,
        bridgePort,
        servicePort,
        onStatus: setStatus,
        onLog: setLog,
        onConnected: connected,
        signal: abort.current.signal,
      });
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const command = `curl -fsSLo /tmp/codex-status-install.sh ${shellQuote(location.origin + '/downloads/install.sh')}\nbash /tmp/codex-status-install.sh ${shellQuote(location.origin)} ${servicePort}`;
  return (
    <div className="landing">
      <header className="landing-nav">
        <a className="brand" href="/">
          <span className="brand-mark">⌁</span>codex<span className="brand-light">status</span>
        </a>
        <nav>
          <a href="#setup">Get started</a>
          <a href="#remote">Remote control</a>
          <a href="#connect">Connect a machine</a>
          {onBack && <button onClick={onBack}>Back to dashboard</button>}
        </nav>
      </header>
      <main>
        <section className="landing-hero">
          <div>
            <span className="eyebrow">A CLEARER VIEW OF WORK IN PROGRESS</span>
            <h1>
              Your Codex sessions.
              <br />
              <em>One clear view.</em>
            </h1>
            <p>
              Know what’s happening, what remains, and when it’s your turn. Start a task, continue a
              session, and follow meaningful progress from your computer or phone.
            </p>
            <a className="primary-button hero-button" href="#setup">
              Connect your Codex →
            </a>
            <a className="hero-button remote-button" href="#remote">
              Remote control →
            </a>
            <div className="hero-notes">
              <span>Runs on your machine</span>
              <span>Your existing Codex login</span>
              <span>No extra model</span>
            </div>
          </div>
          <div className="hero-preview" aria-label="Illustrative dashboard preview">
            <div className="preview-heading">
              <span className="dot" /> WORKSPACE OVERVIEW <span>DEMO PREVIEW</span>
            </div>
            <div className="preview-task">
              <span className="badge running">
                <span className="dot" /> In progress
              </span>
              <h3>Make the gallery feel faster</h3>
              <p>
                Thumbnail caching is ready. Checking the mobile gallery before running the
                regression suite.
              </p>
              <div className="preview-plan">
                ✓ Trace slow requests
                <br />✓ Add thumbnail caching
                <br />
                <span>○ Check mobile scrolling</span>
              </div>
              <footer>
                studio-mac <span>Collector online</span>
              </footer>
            </div>
            <div className="preview-question">
              <span>◉</span>
              <div>
                <strong>A decision is ready for you</strong>
                <p>Keep both versions of duplicate notes?</p>
              </div>
            </div>
          </div>
        </section>
        <RemoteConnect
          onConnected={onConnected}
          onConnectLocal={() => setRemoteSetup(true)}
          onOverview={onOverview}
        />
        <section className="landing-values">
          <article>
            <span>01</span>
            <h3>Keep the context</h3>
            <p>
              Stable summaries stay visible while command output lives in bounded, paginated
              details.
            </p>
          </article>
          <article>
            <span>02</span>
            <h3>Continue the conversation</h3>
            <p>
              Create or resume a one-prompt Codex run from the connected dashboard. Your permission
              choices stay explicit.
            </p>
          </article>
          <article>
            <span>03</span>
            <h3>See every saved session</h3>
            <p>
              Browse saved conversations and inspect live task progress. Connectivity and task
              status are shown separately.
            </p>
          </article>
        </section>
        <section className="setup-section" id="setup">
          <div className="section-heading">
            <span className="eyebrow">GET STARTED</span>
            <h2>A small service. Your own machine.</h2>
            <p>
              The public site serves this interface and the installer. Your prompts, sessions, and
              execution stay on the service you connect to.
            </p>
          </div>
          <div className="setup-grid">
            <article className="setup-card">
              <span className="setup-icon">⌘</span>
              <h3>Set up this machine</h3>
              <p>
                With web2local running locally, install or start Codex Status after approving its
                native dialog.
              </p>
              <div className={`bridge-state ${bridge}`}>
                {bridge === 'ready'
                  ? '● web2local is ready'
                  : bridge === 'checking'
                    ? 'Checking web2local…'
                    : '○ web2local was not found'}
                <button onClick={() => void check()} disabled={busy}>
                  Check again
                </button>
              </div>
              <button
                className="primary-button"
                disabled={bridge !== 'ready' || busy}
                onClick={() => void setup('install')}
              >
                Install with web2local
              </button>
              <button
                className="secondary-button"
                disabled={bridge !== 'ready' || busy}
                onClick={() => void setup('start')}
              >
                Start / connect existing service
              </button>
              <small>
                One-click setup: Linux, Node.js 24.15+ (24.x), Codex CLI, and a systemd user
                session. Your browser may request local-network access.
              </small>
            </article>
            <article className="setup-card">
              <span className="setup-icon">↓</span>
              <h3>No web2local? Start here.</h3>
              <p>
                Download the installer, review it, and run it on your Linux Codex machine. Keep this
                page open to pair automatically.
              </p>
              <button
                className="secondary-button"
                disabled={busy}
                onClick={() => void setup('download')}
              >
                Download installer
              </button>
              <p className="small-help">Or use the terminal:</p>
              <pre className="install-command">{command}</pre>
              <small>
                For macOS or Windows, use the{' '}
                <a href="/guide.html" target="_blank" rel="noreferrer">
                  manual Node.js setup guide
                </a>
                , or connect to an existing Linux service. You can also{' '}
                <a href="https://web2local-bridge.lue-app.com/" target="_blank" rel="noreferrer">
                  set up web2local
                </a>
                .
              </small>
            </article>
          </div>
          <details className="connection-settings">
            <summary>Local connection settings</summary>
            <div>
              <label>
                Service port
                <input
                  aria-label="Service port"
                  type="number"
                  min="1024"
                  max="65535"
                  value={servicePort}
                  onChange={(e) => setServicePort(Number(e.target.value))}
                />
              </label>
              <label>
                web2local port
                <input
                  aria-label="web2local port"
                  type="number"
                  min="1"
                  max="65535"
                  value={bridgePort}
                  onChange={(e) => setBridgePort(Number(e.target.value))}
                />
              </label>
            </div>
          </details>
          {status && (
            <p className="setup-status" role="status">
              {status}
              {busy && (
                <button
                  onClick={() => {
                    abort.current?.abort();
                    setBusy(false);
                    setStatus(
                      'Connection waiting stopped. The approved installer may still be running on the machine.',
                    );
                  }}
                >
                  Stop waiting
                </button>
              )}
            </p>
          )}
          {error && errorArea === 'setup' && (
            <p className="warning" role="alert">
              {error}
            </p>
          )}
          {log && <pre className="output">{log}</pre>}
        </section>
        <section className="connect-section" id="connect">
          <div>
            <span className="eyebrow">ALREADY RUNNING SOMEWHERE?</span>
            <h2>Bring that machine into view.</h2>
            <p>
              Connect to its private HTTPS address, or forward its service port over SSH. You can
              then launch and resume Codex runs and follow their progress remotely.
            </p>
            <p className="small-help">
              web2local controls the computer it runs on. A bridge on this device does not install
              the service on another machine.
            </p>
          </div>
          <form
            className="connect-form"
            onSubmit={async (e) => {
              e.preventDefault();
              setErrorArea('connect');
              setError('');
              setBusy(true);
              try {
                setTarget(address.trim());
                if (password) {
                  const session = await api<{ session: string }>('/api/login', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ password }),
                  });
                  setSession(session.session);
                }
                const auth = await api<AuthState>('/api/auth');
                if (!auth.authenticated)
                  throw new Error(
                    'Enter this service’s dashboard password or pair it with web2local.',
                  );
                setPassword('');
                connected(auth);
              } catch (cause) {
                setError((cause as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            {savedConnections().length > 0 && (
              <label>
                Saved machines
                <select
                  aria-label="Saved machines"
                  defaultValue=""
                  onChange={(e) => {
                    if (e.target.value) setAddress(e.target.value);
                  }}
                >
                  <option value="">Choose a connection</option>
                  {savedConnections().map((c) => (
                    <option key={c.address} value={c.address}>
                      {c.label ? `${c.label} · ` : ''}
                      {c.address}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label htmlFor="service-address">Service address</label>
            <input
              id="service-address"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              placeholder="https://my-codex-machine.example.com"
              required
            />
            <label htmlFor="password">Dashboard password</label>
            <input
              id="password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
            />
            <button className="primary-button" disabled={busy}>
              Open dashboard
            </button>
            {error && errorArea === 'connect' && (
              <p className="warning" role="alert">
                {error}
              </p>
            )}
            <small>
              Stored connections contain addresses and labels only. Login tokens stay in this page’s
              memory. On the service machine, the password is in{' '}
              <code>~/.config/codex-status/service.env</code> (or <code>.env</code> for
              development).
            </small>
          </form>
        </section>
      </main>
      <footer className="landing-footer">
        <span>codex status · A calm place for work in progress.</span>
        <a href="/guide.html">Setup & connection guide →</a>
      </footer>
    </div>
  );
}
