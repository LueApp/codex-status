import { useEffect, useRef, useState } from 'react';
import packageJson from '../../package.json' with { type: 'json' };
import { type AuthState } from './transport.js';
import { useApiClient } from './ApiContext.js';
import { beginSetup, bridgeRequest, shellQuote } from './web2local.js';
import { newerVersion } from './service-version.js';

export function ServiceUpdate({
  auth,
  activeRuns,
  onUpdated,
}: {
  auth: AuthState;
  activeRuns: number;
  onUpdated: (auth: AuthState) => void;
}) {
  const { api, connectionScope, isLocalConnection } = useApiClient();
  const [siteVersion, setSiteVersion] = useState(packageJson.version);
  const [installed, setInstalled] = useState(auth.version ?? '');
  const [installerAvailable, setInstallerAvailable] = useState(false);
  const [open, setOpen] = useState(false);
  const [bridgePort, setBridgePort] = useState(7878);
  const [bridgeReady, setBridgeReady] = useState(false);
  const [onThisMachine, setOnThisMachine] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [log, setLog] = useState('');
  const abort = useRef<AbortController | null>(null);
  const service = new URL(connectionScope()).origin;
  const url = new URL(service);
  const local = isLocalConnection();
  const servicePort = Number(url.port);
  const updateAvailable = !!installed && newerVersion(siteVersion, installed);
  const updateRecommended = !installed;

  const check = async () => {
    const [manifest, health] = await Promise.allSettled([
      fetch('/downloads/manifest.json', { cache: 'no-store' }).then(async (response) => {
        if (!response.ok) throw new Error('Installer unavailable');
        const body: { version?: string } = await response.json();
        if (!body.version) throw new Error('Installer version unavailable');
        return body.version;
      }),
      api<{ service: string; version: string }>('/api/health'),
    ]);
    if (manifest.status === 'fulfilled') {
      setSiteVersion(manifest.value);
      setInstallerAvailable(true);
    }
    if (health.status === 'fulfilled' && health.value.service === 'codex-status')
      setInstalled(health.value.version);
    else setInstalled(auth.version ?? '');
  };
  useEffect(() => {
    void check();
    return () => abort.current?.abort();
  }, [service, auth.version]);
  useEffect(() => {
    if (updateAvailable || updateRecommended) setOpen(true);
  }, [updateAvailable, updateRecommended]);
  const checkBridge = async () => {
    try {
      await bridgeRequest(bridgePort, '/status');
      setBridgeReady(true);
    } catch {
      setBridgeReady(false);
    }
  };
  useEffect(() => {
    if (open && local && installerAvailable) void checkBridge();
  }, [open, local, installerAvailable, bridgePort]);
  const upgrade = async () => {
    if (busy || activeRuns || !local || !installerAvailable || !bridgeReady) return;
    setBusy(true);
    setError('');
    setLog('');
    abort.current = new AbortController();
    try {
      await beginSetup({
        mode: 'install',
        bridgePort,
        servicePort,
        signal: abort.current.signal,
        onStatus: setStatus,
        onLog: setLog,
        onConnected: (next) => {
          onUpdated(next);
          void check();
          setStatus('Service updated and connected.');
        },
      });
    } catch (cause) {
      if (!abort.current.signal.aborted) setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const command = `curl -fsSLo /tmp/codex-status-install.sh ${shellQuote(location.origin + '/downloads/install.sh')}\nbash /tmp/codex-status-install.sh ${shellQuote(location.origin)} ${local ? servicePort || 4310 : 4310}`;
  return (
    <section
      className={`service-update ${updateAvailable || updateRecommended ? 'available' : ''}`}
      aria-label="Service update"
    >
      <button
        type="button"
        className="service-update-toggle"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {updateAvailable
          ? `Update available · service ${installed} → ${siteVersion}`
          : updateRecommended
            ? 'Service version unknown · update recommended'
            : `Service ${installed || 'version unknown'} · check updates`}
      </button>
      {open && (
        <div className="service-update-panel">
          <div className="service-update-heading">
            <h2>Machine service update</h2>
            <button type="button" onClick={() => void check()}>
              Check again
            </button>
          </div>
          <p>
            Connected service: <strong>{installed || 'version not reported'}</strong> · Available
            site: <strong>{siteVersion}</strong>
          </p>
          {updateAvailable ? (
            <p>A newer machine service is available.</p>
          ) : (
            <p>
              {installed
                ? 'This service matches the available version.'
                : 'This service does not report its version. You can still use the installer below.'}
            </p>
          )}
          <p className="service-update-run-state">
            {activeRuns > 0
              ? `Finish ${activeRuns} active run${activeRuns === 1 ? '' : 's'} before updating. Installation restarts the service and collector.`
              : 'No active runs. Installation restarts the service and collector.'}
          </p>
          {local && installerAvailable && (
            <div className="service-update-actions">
              <label className="service-update-confirm">
                <input
                  type="checkbox"
                  checked={onThisMachine}
                  onChange={(event) => setOnThisMachine(event.target.checked)}
                />
                This service runs on this Linux machine
              </label>
              <label>
                web2local port
                <input
                  type="number"
                  min="1"
                  max="65535"
                  value={bridgePort}
                  onChange={(event) => setBridgePort(Number(event.target.value))}
                />
              </label>
              <button type="button" onClick={() => void checkBridge()} disabled={busy}>
                Check web2local
              </button>
              <button
                type="button"
                className="primary-button"
                disabled={
                  !onThisMachine ||
                  !bridgeReady ||
                  !!activeRuns ||
                  busy ||
                  !Number.isInteger(servicePort) ||
                  servicePort < 1024
                }
                onClick={() => void upgrade()}
              >
                {busy ? 'Updating…' : 'Update with web2local'}
              </button>
              <small>
                {bridgeReady
                  ? 'web2local is ready on this machine.'
                  : 'Start web2local on this machine, or use the installer below.'}
              </small>
            </div>
          )}
          {installerAvailable ? (
            <div className="service-update-manual">
              <p>
                On the Codex machine, review and run the installer after active work finishes.
                Replace the service port in the command if it differs from the default.
              </p>
              <pre>{command}</pre>
              <a href="/downloads/install.sh" download="codex-status-install.sh">
                Download installer
              </a>
            </div>
          ) : (
            <p>
              Open the <a href="https://codex-status.lue-app.com/">published website</a> on the
              Codex machine to get its verified installer.
            </p>
          )}
          {status && (
            <p role="status">
              {status}
              {busy && (
                <button type="button" onClick={() => abort.current?.abort()}>
                  Stop waiting
                </button>
              )}
            </p>
          )}
          {error && (
            <p className="warning" role="alert">
              {error}
            </p>
          )}
          {log && <pre className="output">{log}</pre>}
        </div>
      )}
    </section>
  );
}
