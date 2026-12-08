import { directClient, setSessionFor, selectDirectMachine, type AuthState } from './transport.js';
export const sha256 = async (value: string) =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))),
    (b) => b.toString(16).padStart(2, '0'),
  ).join('');
export const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
export async function bridgeRequest(port: number, path: string, body?: unknown) {
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('Choose a valid web2local port.');
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(body === undefined ? 3000 : 145000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error ?? 'web2local request failed.');
  return result;
}
export async function installerSource(expectedVersion?: string) {
  const [sourceResponse, manifestResponse] = await Promise.all([
    fetch('/downloads/install.sh', { cache: 'no-store' }),
    fetch('/downloads/manifest.json', { cache: 'no-store' }),
  ]);
  if (!sourceResponse.ok || !manifestResponse.ok)
    throw new Error('Installer not built here. Use the published site or npm run site:build.');
  const source = await sourceResponse.text(),
    manifest = await manifestResponse.json();
  if (expectedVersion && manifest.version !== expectedVersion)
    throw new Error('The published version changed. Check again before updating.');
  if ((await sha256(source)) !== manifest.sha256)
    throw new Error('Installer checksum mismatch. Reload the page and retry.');
  return source;
}
export function downloadScript(source: string, filename: string) {
  const url = URL.createObjectURL(new Blob([source], { type: 'text/x-shellscript' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export function updateArguments(port: string, deviceId?: string) {
  return `${shellQuote(location.origin)} --update ${shellQuote(port)}${deviceId ? ' ' + shellQuote(deviceId) : ''}`;
}

export async function updateSource(version: string, port: string, deviceId?: string) {
  return (await installerSource(version)).replace(
    '# CODEX_STATUS_ARGUMENTS',
    `set -- ${updateArguments(port, deviceId)}`,
  );
}

async function deployScript(port: number, source: string, mode: string, signal: AbortSignal) {
  signal.throwIfAborted();
  await bridgeRequest(port, '/handshake', { origin: location.origin });
  const digest = await sha256(source);
  signal.throwIfAborted();
  const result = await bridgeRequest(port, '/deploy', {
    source,
    sha256: digest,
    filename: `codex-status-${mode}.sh`,
    command: 'bash',
    args: [],
  });
  return result.pid as number | undefined;
}

export async function updateWithWeb2local({
  bridgePort,
  service,
  deviceId,
  version,
  signal,
  onStatus,
  onLog,
}: {
  bridgePort: number;
  service: string;
  deviceId?: string;
  version: string;
  signal: AbortSignal;
  onStatus: (message: string) => void;
  onLog: (message: string) => void;
}): Promise<AuthState> {
  const direct = directClient(service);
  if (!direct.isLocalConnection())
    throw new Error('web2local requires a local connection to this PC.');
  const source = await updateSource(version, new URL(service).port, deviceId);
  onStatus('Approve the service update in web2local on this machine.');
  let pid = await deployScript(bridgePort, source, 'update', signal);
  onStatus('Waiting for the updated service to reconnect…');
  const deadline = Date.now() + 5 * 60000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    signal.throwIfAborted();
    if (pid) {
      const processes = await bridgeRequest(bridgePort, '/ps');
      if (processes.processes?.some((p: { pid: number }) => p.pid === pid)) continue;
      const log = await bridgeRequest(bridgePort, `/logs?pid=${pid}`).catch(() => undefined);
      // Some older bridges remove finished processes and their logs together.
      const tail = String(log?.tail ?? '').slice(-8000);
      onLog(tail);
      if (tail && !tail.includes('Service started.'))
        throw new Error(
          'Update stopped before the service restarted. Review the installer output.',
        );
      pid = undefined;
    }
    try {
      const next = await direct.api<AuthState>('/api/auth', {
        signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
      });
      if (
        next.authenticated &&
        !next.remote &&
        next.version === version &&
        (!deviceId || next.accountMachine?.id === deviceId)
      )
        return next;
    } catch {
      /* The service may still be restarting. */
    }
  }
  throw new Error('The installed version could not be confirmed. Check the service connection.');
}

export async function beginSetup(options: {
  mode: 'install' | 'start' | 'download';
  bridgePort: number;
  servicePort: number;
  onStatus: (message: string) => void;
  onLog: (message: string) => void;
  onConnected: (auth: AuthState) => void;
  signal: AbortSignal;
}) {
  const { mode, bridgePort, servicePort, onStatus, onLog, onConnected, signal } = options;
  if (!Number.isInteger(servicePort) || servicePort < 1024 || servicePort > 65535)
    throw new Error('Use a service port from 1024 to 65535.');
  const secret = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
      b.toString(16).padStart(2, '0'),
    ).join(''),
    hash = await sha256(secret);
  const address = `http://127.0.0.1:${servicePort}`;
  const { api } = directClient(address);
  const source =
    mode === 'start'
      ? `#!/usr/bin/env bash\nset -euo pipefail\nnode "$HOME/.local/lib/codex-status/scripts/configure-machine.mjs" ${shellQuote(location.origin)} '' ${shellQuote(hash)}\nsystemctl --user start codex-status.service codex-status-collector.service\n`
      : (await installerSource()).replace(
          '# CODEX_STATUS_ARGUMENTS',
          `set -- ${shellQuote(location.origin)} ${shellQuote(String(servicePort))} ${shellQuote(hash)}`,
        );
  let pid: number | undefined;
  if (mode === 'download') {
    downloadScript(source, 'codex-status-install.sh');
    onStatus(
      'Run bash ~/Downloads/codex-status-install.sh on Linux. Keep this tab open to finish pairing.',
    );
  } else {
    onStatus('Approve the website and script in the web2local dialog on this machine.');
    pid = await deployScript(bridgePort, source, mode, signal);
    onStatus(
      mode === 'install'
        ? 'Installing the local service…'
        : 'Starting and connecting to the local service…',
    );
  }
  const deadline = Date.now() + 5 * 60000;
  while (Date.now() < deadline && !signal.aborted) {
    await new Promise((r) => setTimeout(r, 1500));
    try {
      const paired = await api<{ session: string }>('/api/pair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]),
      });
      setSessionFor(address, paired.session);
      const auth = await api<AuthState>('/api/auth');
      if (auth.authenticated && !signal.aborted) {
        selectDirectMachine(address);
        onConnected(auth);
        return;
      }
    } catch {
      /* The service may still be starting or not have the pending pairing record yet. */
    }
    if (pid) {
      const processes = await bridgeRequest(bridgePort, '/ps');
      if (!processes.processes?.some((p: any) => p.pid === pid)) {
        const log = await bridgeRequest(bridgePort, `/logs?pid=${pid}`);
        onLog(String(log.tail ?? '').slice(-8000));
        pid = undefined;
        if (!/Service started|Private configuration saved/.test(String(log.tail ?? '')))
          throw new Error('Setup stopped before the service was ready. Review the output below.');
      }
    }
  }
  if (!signal.aborted)
    throw new Error(
      'The service has not connected yet. Check its address and user-service status, then try again.',
    );
}
