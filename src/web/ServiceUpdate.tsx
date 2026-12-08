import { useCallback, useEffect, useRef, useState } from 'react';
import packageJson from '../../package.json' with { type: 'json' };
import { type AuthState } from './transport.js';
import type { ApiClient } from './api-client.js';
import type { Snapshot } from '../shared/events.js';
import {
  downloadScript,
  updateArguments,
  updateSource,
  updateWithWeb2local,
  bridgeRequest,
  shellQuote,
} from './web2local.js';
import { newerVersion, type ServiceUpdateReceipt } from '../shared/service-version.js';

export interface UpdateTarget {
  key: string;
  name?: string;
  deviceId?: string;
  client: ApiClient;
  auth?: AuthState;
  snapshot?: Snapshot | null;
  unavailable?: string;
  onUpdated: (auth: AuthState) => void;
}

export function ServiceUpdates({ targets }: { targets: UpdateTarget[] }) {
  const [published, setPublished] = useState<string>();
  const checkManifest = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await fetch('/downloads/manifest.json', { cache: 'no-store', signal });
      if (!response.ok) throw new Error('Installer unavailable');
      const { version } = await response.json();
      if (!signal?.aborted) setPublished(typeof version === 'string' ? version : undefined);
    } catch {
      if (!signal?.aborted) setPublished(undefined);
    }
  }, []);
  const enabled = targets.length > 0;
  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    const refresh = () => {
      if (!document.hidden) void checkManifest(abort.signal);
    };
    refresh();
    const timer = setInterval(refresh, 300000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      abort.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [enabled, checkManifest]);
  return targets.map((target) => (
    <ServiceUpdate
      key={target.key}
      target={target}
      published={published}
      checkManifest={checkManifest}
    />
  ));
}

function activeRunCount(snapshot: Snapshot, auth: AuthState) {
  return snapshot.tasks.filter(
    (task) =>
      !task.demo && !task.endedAt && (!auth.collectorId || task.collectorId === auth.collectorId),
  ).length;
}

function ServiceUpdate({
  target,
  published,
  checkManifest,
}: {
  target: UpdateTarget;
  published?: string;
  checkManifest: () => Promise<void>;
}) {
  const { auth, client, snapshot, name, unavailable, onUpdated } = target;
  const { api, connectionScope, isLocalConnection } = client;
  const activeRuns = snapshot && auth && !unavailable ? activeRunCount(snapshot, auth) : undefined;
  const siteVersion = published ?? packageJson.version;
  const [checkedVersion, setInstalled] = useState<string>();
  const installed = checkedVersion ?? auth?.version ?? '';
  const [open, setOpen] = useState(false);
  const [bridgePort, setBridgePort] = useState(7878);
  const [bridgeReady, setBridgeReady] = useState(false);
  const [onThisMachine, setOnThisMachine] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [remoteUpdate, setRemoteUpdate] = useState<ServiceUpdateReceipt | null>(null);
  const [remoteCheck, setRemoteCheck] = useState(0);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [log, setLog] = useState('');
  const abort = useRef<AbortController | null>(null);
  const service = new URL(connectionScope()).origin;
  const local = isLocalConnection();
  const port = local ? new URL(service).port : '';
  const servicePort = Number(port);
  const updateAvailable = !!installed && newerVersion(siteVersion, installed);
  const updateRecommended = checkedVersion !== undefined && !installed && !!auth?.authenticated;
  const relayCapable = !local && !!target.deviceId && !!auth?.canUpdateService;
  const watching = remoteUpdate?.state === 'installing';

  useEffect(() => {
    if (!open || !relayCapable || unavailable || sending) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function readUpdate() {
      let pending = watching;
      try {
        const { update } = await api<{ update: ServiceUpdateReceipt | null }>(
          '/api/service-update',
          {
            signal: controller.signal,
          },
        );
        if (controller.signal.aborted) return;
        if (update?.state === 'installed') {
          pending = true;
          const health = await api<{ service: string; version: string }>('/api/health', {
            signal: controller.signal,
          });
          if (controller.signal.aborted) return;
          if (
            health.service === 'codex-status' &&
            (health.version === update.version || newerVersion(health.version, update.version))
          ) {
            setInstalled(health.version);
            setRemoteUpdate({ ...update, state: 'installed' });
            pending = false;
          } else {
            setRemoteUpdate({
              version: update.version,
              state: 'failed',
              message:
                'The installer finished but the service reports an earlier version. Check the service on this PC.',
            });
            pending = false;
          }
        } else {
          setRemoteUpdate(update);
          pending = update?.state === 'installing';
        }
      } catch {
        // The relay can disconnect while the installer restarts the service.
      }
      if (pending && !controller.signal.aborted) timer = setTimeout(readUpdate, 4000);
    }
    void readUpdate();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [open, relayCapable, unavailable, sending, api, remoteCheck, watching, published]);

  const updateOverRelay = async () => {
    if (
      !relayCapable ||
      !published ||
      !updateAvailable ||
      activeRuns !== 0 ||
      sending ||
      watching ||
      !client.isAvailable()
    )
      return;
    const controller = new AbortController();
    abort.current = controller;
    setSending(true);
    setError('');
    try {
      const { update } = await api<{ update: ServiceUpdateReceipt }>('/api/service-update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId: target.deviceId, version: published }),
        signal: controller.signal,
      });
      if (!controller.signal.aborted) setRemoteUpdate(update);
    } catch (cause) {
      if (!controller.signal.aborted) setError((cause as Error).message);
    } finally {
      if (!controller.signal.aborted) setSending(false);
    }
  };

  const checkHealth = useCallback(
    async (signal?: AbortSignal) => {
      if (!auth?.authenticated || unavailable) return;
      try {
        const health = await api<{ service: string; version: string }>('/api/health', { signal });
        if (!signal?.aborted)
          setInstalled(health.service === 'codex-status' ? health.version : (auth.version ?? ''));
      } catch {
        if (!signal?.aborted) setInstalled(auth.version ?? '');
      }
    },
    [api, auth?.authenticated, auth?.version, unavailable],
  );
  useEffect(() => {
    const controller = new AbortController();
    void checkHealth(controller.signal);
    return () => controller.abort();
  }, [checkHealth]);
  useEffect(() => () => abort.current?.abort(), []);
  useEffect(() => {
    if (!unavailable && (updateAvailable || updateRecommended)) setOpen(true);
  }, [updateAvailable, updateRecommended, unavailable]);
  const checkBridge = async () => {
    try {
      await bridgeRequest(bridgePort, '/status');
      setBridgeReady(true);
    } catch {
      setBridgeReady(false);
    }
  };
  useEffect(() => {
    if (open && local && published && !unavailable) void checkBridge();
  }, [open, local, published, unavailable, bridgePort]);
  const upgrade = async () => {
    if (
      busy ||
      activeRuns !== 0 ||
      !auth ||
      !local ||
      !published ||
      !bridgeReady ||
      !onThisMachine ||
      !client.isAvailable()
    )
      return;
    const controller = new AbortController();
    abort.current = controller;
    setBusy(true);
    setError('');
    setLog('');
    try {
      const fresh = await api<Snapshot>('/api/snapshot', { signal: controller.signal });
      if (activeRunCount(fresh, auth))
        throw new Error('Finish active runs on this PC before updating.');
      const next = await updateWithWeb2local({
        bridgePort,
        service,
        deviceId: target.deviceId,
        version: published,
        signal: controller.signal,
        onStatus: setStatus,
        onLog: setLog,
      });
      if (!controller.signal.aborted) {
        setInstalled(next.version ?? published);
        setStatus('Service updated and connected.');
        onUpdated(next);
      }
    } catch (cause) {
      if (!controller.signal.aborted) setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const command = `curl -fsSLo /tmp/codex-status-install.sh ${shellQuote(location.origin + '/downloads/install.sh')}\nbash /tmp/codex-status-install.sh ${updateArguments(port, target.deviceId)}`;
  return (
    <section
      className={`service-update ${updateAvailable || updateRecommended ? 'available' : ''}`}
      aria-label={name ? `Service update for ${name}` : 'Service update'}
    >
      <button
        type="button"
        className="service-update-toggle"
        disabled={!!unavailable && !busy && !watching}
        aria-expanded={open && (!unavailable || busy || watching)}
        onClick={() => setOpen(!open)}
      >
        {name && `${name} · `}
        {unavailable && !busy
          ? [unavailable, installed && `Last known service ${installed}`]
              .filter(Boolean)
              .join(' · ')
          : updateAvailable
            ? `Update available · service ${installed} → ${siteVersion}`
            : updateRecommended
              ? 'Service version unknown · update recommended'
              : `Service ${installed || 'version unknown'} · check updates`}
      </button>
      {open && (!unavailable || busy || watching) && (
        <div className="service-update-panel">
          <div className="service-update-heading">
            <h2>{name ? `Service update for ${name}` : 'Machine service update'}</h2>
            <button
              type="button"
              onClick={() => {
                void checkManifest();
                void checkHealth();
                setRemoteCheck((count) => count + 1);
              }}
            >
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
                ? 'This service is up to date.'
                : 'This service does not report its version. You can still use the installer below.'}
            </p>
          )}
          <p className="service-update-run-state">
            {activeRuns === undefined
              ? 'Waiting for current run status.'
              : activeRuns > 0
                ? `Finish ${activeRuns} active run${activeRuns === 1 ? '' : 's'} before updating. Installation restarts the service and collector.`
                : snapshot?.tasksTruncated
                  ? 'The task list is limited. The installer checks all runs before updating.'
                  : 'No active runs. Installation restarts the service and collector.'}
          </p>
          {relayCapable && published && updateAvailable && (
            <button
              type="button"
              className="primary-button"
              disabled={!!unavailable || activeRuns !== 0 || sending || watching}
              onClick={() => void updateOverRelay()}
            >
              {sending || watching ? 'Updating…' : `Install ${published} on ${name ?? 'this PC'}`}
            </button>
          )}
          {remoteUpdate && (remoteUpdate.version === siteVersion || watching) && (
            <p role={remoteUpdate.state === 'failed' ? 'alert' : 'status'}>
              {remoteUpdate.state === 'failed'
                ? remoteUpdate.message
                : remoteUpdate.state === 'installed'
                  ? `Service ${remoteUpdate.version} verified on ${name ?? 'this PC'}.`
                  : `Updating ${name ?? 'this PC'} to ${remoteUpdate.version}. Waiting for the service to reconnect.`}
            </p>
          )}
          {auth?.remote && !relayCapable && updateAvailable && (
            <p>
              Run the Linux installer on {name ?? 'the paired PC'} once to enable future one-click
              updates from another computer.
            </p>
          )}
          {local && published && (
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
                  activeRuns !== 0 ||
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
          {published ? (
            <div className="service-update-manual">
              <p>
                Run this command on {name ?? 'the Codex machine'} after active work finishes. It
                preserves the existing service configuration.
              </p>
              <pre>{command}</pre>
              <button
                type="button"
                className="machine-switch"
                onClick={async () => {
                  setError('');
                  try {
                    const source = await updateSource(published, port, target.deviceId);
                    downloadScript(source, 'codex-status-update.sh');
                  } catch (cause) {
                    setError((cause as Error).message);
                  }
                }}
              >
                Download update installer
              </button>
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
