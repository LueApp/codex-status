import { spawn } from 'node:child_process';
import { MonitorError, normalizeUsage, rpcError } from './normalize.js';

export function codexEnv(home) {
  // Allowlist avoids inheriting an API key, token, home override, or provider route.
  const env = {};
  for (const key of [
    'HOME',
    'USER',
    'LOGNAME',
    'PATH',
    'LANG',
    'LC_ALL',
    'TMPDIR',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
    'no_proxy',
    'SSL_CERT_FILE',
    'SSL_CERT_DIR',
    'CODEX_CA_CERTIFICATE',
    'TERM',
    'DISPLAY',
    'WAYLAND_DISPLAY',
    'XDG_RUNTIME_DIR',
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  if (home) env.CODEX_HOME = home;
  else {
    // The machine profile uses the CLI's configured home and credential store.
    for (const key of [
      'CODEX_HOME',
      'DBUS_SESSION_BUS_ADDRESS',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'XDG_STATE_HOME',
      'XDG_CACHE_HOME',
    ])
      if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return { ...env, RUST_LOG: 'off' };
}
export const codexOverrides = [
  '-c',
  'cli_auth_credentials_store="file"',
  '-c',
  'model_provider="openai"',
];

export class RpcClient {
  constructor(bin, home, onNotification = () => {}) {
    this.pending = new Map();
    this.id = 0;
    this.buffer = '';
    this.closed = false;
    this.child = spawn(
      bin,
      ['app-server', '--listen', 'stdio://', ...(home ? codexOverrides : [])],
      {
        cwd: home ?? undefined,
        env: codexEnv(home),
        stdio: ['pipe', 'pipe', 'ignore'],
      },
    );
    this.child.stdin.on('error', () => this.fail(new MonitorError('refresh_failed')));
    this.child.on('error', () => this.fail(new MonitorError('cli_unavailable')));
    this.child.on('exit', () => this.fail(new MonitorError('refresh_failed')));
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => {
      this.buffer += chunk;
      if (this.buffer.length > 2 * 1024 * 1024) {
        this.fail(new MonitorError('invalid_response'));
        this.close();
        return;
      }
      let end;
      while ((end = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 1);
        if (!line.trim()) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          this.fail(new MonitorError('invalid_response'));
          return;
        }
        if (!message || typeof message !== 'object') continue;
        if (message.method && message.id === undefined) {
          onNotification(message);
          continue;
        }
        if (message.method && message.id !== undefined) {
          this.send({
            id: message.id,
            error: { code: -32601, message: 'Read-only monitoring client' },
          });
          continue;
        }
        const pending = this.pending.get(message.id);
        if (!pending) continue; // Account notifications are unsolicited and need no reply.
        this.pending.delete(message.id);
        if (message.error) pending.reject(rpcError(message.error));
        else pending.resolve(message.result);
      }
    });
  }
  send(message) {
    if (!this.closed) this.child.stdin.write(JSON.stringify(message) + '\n');
  }
  request(method, params = {}) {
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      this.pending.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }
  fail(error) {
    this.failure ??= error;
    for (const p of this.pending.values()) p.reject(error);
    this.pending.clear();
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.fail(new MonitorError('refresh_failed'));
    this.child.stdin.destroy();
    this.child.kill('SIGTERM');
    const timer = setTimeout(() => {
      if (this.child.exitCode === null) this.child.kill('SIGKILL');
    }, 1000);
    timer.unref();
    this.child.once('exit', () => clearTimeout(timer));
  }
}

async function withAccount(config, home, signal, action) {
  const rpc = new RpcClient(config.codexBin, home);
  const abort = () => {
    rpc.fail(new MonitorError('timeout'));
    rpc.close();
  };
  const timer = setTimeout(abort, config.timeoutSeconds * 1000);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  try {
    await rpc.request('initialize', {
      clientInfo: { name: 'codex_usage_watch', title: 'Codex Usage Watch', version: '1.0.0' },
    });
    rpc.send({ method: 'initialized', params: {} });
    const info = await rpc.request('account/read', { refreshToken: false });
    if (!info?.account) throw new MonitorError('login_required');
    if (info.account.type !== 'chatgpt') throw new MonitorError('unsupported_auth');
    const read = async () => {
      let limits;
      try {
        limits = await rpc.request('account/rateLimits/read');
      } catch (error) {
        if (error.kind !== 'login_required') throw error;
        // One recovery via Codex-managed refresh; never implement OAuth ourselves.
        await rpc.request('account/read', { refreshToken: true });
        limits = await rpc.request('account/rateLimits/read');
      }
      try {
        return normalizeUsage(limits);
      } catch {
        throw new MonitorError('invalid_response');
      }
    };
    return await action(rpc, read);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    rpc.close();
  }
}

export const readAccountUsage = (config, home, signal) =>
  withAccount(config, home, signal, (_, read) => read());

export function consumeResetCredit(config, home, attempt, signal, manual = false) {
  return withAccount(config, home, signal, async (rpc, read) => {
    // Revalidate the selected credit on this authenticated connection just before
    // redemption. Never let the backend select an unrelated, later-expiring credit.
    const usage = await read();
    const credit = usage.resetCredits?.credits?.find((c) => c.id === attempt.creditId);
    const now = Date.now() / 1000;
    if (
      !usage.resetCredits?.availableCount ||
      credit?.status !== 'available' ||
      credit.resetType !== 'codexRateLimits' ||
      !credit.expiryKnown ||
      !Number.isFinite(credit.expiresAt) ||
      credit.expiresAt <= now ||
      (!manual && credit.expiresAt - now > 300)
    )
      return 'unavailable';
    if (signal?.aborted) throw new MonitorError('timeout');
    const result = await rpc.request('account/rateLimitResetCredit/consume', {
      creditId: attempt.creditId,
      idempotencyKey: attempt.idempotencyKey,
    });
    if (!['reset', 'alreadyRedeemed', 'nothingToReset', 'noCredit'].includes(result?.outcome))
      throw new MonitorError('invalid_response');
    return result.outcome;
  });
}
