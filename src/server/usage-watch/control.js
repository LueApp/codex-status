import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { validateConfig, writePrivate } from './config.js';
import { RpcClient } from './codex.js';
import { MonitorError } from './normalize.js';
import { ResetTracker } from './reset-credits.js';

export const LOGIN_ERROR_TEXT = {
  cli_unavailable: 'Cannot start Codex. Check the installed CLI path and service permissions.',
  incompatible_cli: 'This Codex CLI does not support device sign-in. Update the installed CLI.',
  access_denied:
    'The sign-in server rejected the device-code request (403). Check the Linux collector proxy/network settings; device login may also be restricted.',
  network_error:
    'Codex cannot reach the sign-in server. Check the Linux collector proxy/network and certificate settings.',
  timeout: 'Codex sign-in timed out. Check Linux connectivity and proxy settings.',
  invalid_response: 'Codex returned an invalid device sign-in response. Check CLI compatibility.',
};

export const SETTINGS = [
  'pollIntervalSeconds',
  'timeoutSeconds',
  'retryBaseSeconds',
  'retryMaxSeconds',
  'manualCooldownSeconds',
  'staleAfterSeconds',
  'lowAllowancePercent',
  'autoUseResetCredits',
];
export class ControlError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}
export class ControlPanel {
  constructor(
    config,
    collector,
    configPath,
    stateDir,
    rpcFactory = (...args) => new RpcClient(...args),
  ) {
    this.config = config;
    this.collector = collector;
    this.configPath = configPath;
    this.stateDir = stateDir;
    this.rpcFactory = rpcFactory;
    this.login = null;
  }
  settings() {
    return Object.fromEntries(SETTINGS.map((key) => [key, this.config[key]]));
  }
  persist(next) {
    const validated = validateConfig(next);

    writePrivate(this.configPath, JSON.stringify(validated, null, 2) + '\n');
    Object.assign(this.config, validated);
  }
  saveSettings(body) {
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      Object.keys(body).some((k) => !SETTINGS.includes(k))
    )
      throw new ControlError('Only polling and warning settings can be changed here.');
    try {
      this.persist({ ...this.config, ...body });
    } catch (e) {
      throw new ControlError(e.code ? 'Settings could not be saved.' : e.message);
    }
    for (const state of this.collector.states)
      if (!state.error)
        state.nextPollAt = Math.min(
          state.nextPollAt,
          this.collector.now() + this.config.pollIntervalSeconds,
        );
    return this.settings();
  }
  addAccount(body) {
    if (this.config.accounts.length >= 32)
      throw new ControlError('A maximum of 32 accounts is supported.');
    const id = 'account-' + randomBytes(6).toString('hex');
    const account = { id, alias: body?.alias };
    let next;
    try {
      next = validateConfig({ ...this.config, accounts: [...this.config.accounts, account] });
    } catch {
      throw new ControlError('Choose a name between 1 and 80 characters.');
    }
    const saved = next.accounts.at(-1);
    const state = this.collector.createState(saved);
    this.persist(next);
    this.collector.states.push(state);
    return saved;
  }
  account(id) {
    const account = this.collector.states.find((a) => a.id === id);
    if (!account) throw new ControlError('Account not found.', 404);
    if (account.source === 'machine')
      throw new ControlError('The Codex CLI on this PC manages this account.', 409);
    return account;
  }
  changeAccount(id, body) {
    const account = this.account(id);
    if (account.loginPending || account.refreshing)
      throw new ControlError('Wait for the account operation to finish.', 409);
    if (body?.action === 'remove') {
      this.persist({ ...this.config, accounts: this.config.accounts.filter((a) => a.id !== id) });
      this.collector.states = this.collector.states.filter((a) => a.id !== id);
      if (this.login?.accountId === id) this.login = null;
      return { ok: true }; // Credentials are retained on Linux, never deleted by a browser request.
    }
    if (body?.action !== 'rename') throw new ControlError('Unknown account action.');
    try {
      this.persist({
        ...this.config,
        accounts: this.config.accounts.map((a) => (a.id === id ? { id, alias: body.alias } : a)),
      });
    } catch {
      throw new ControlError('Choose a name between 1 and 80 characters.');
    }
    account.alias = this.config.accounts.find((a) => a.id === id).alias;
    return { ok: true };
  }
  loginStatus() {
    if (!this.login) return { status: 'idle' };
    const { accountId, status, userCode, verificationUrl, expiresAt, message } = this.login;
    return { accountId, status, userCode, verificationUrl, expiresAt, message };
  }
  finishLogin(status, message = null) {
    const flow = this.login;
    if (!flow || !['starting', 'pending'].includes(flow.status)) return;
    flow.status = status;
    flow.message = message;
    delete flow.userCode;
    delete flow.verificationUrl;
    clearTimeout(flow.timer);
    clearTimeout(flow.startTimer);
    flow.rpc?.close();
    const account = this.collector.states.find((a) => a.id === flow.accountId);
    if (account) {
      account.loginPending = false;
      if (status === 'completed') {
        // The old login's quota must not appear under a newly authenticated identity.
        account.buckets = [];
        account.lastSuccessAt = null;
        account.error = null;
        account.resetCredits = null;
        account.resetAttempts.clear();
        account.resetTracker = new ResetTracker(account.home, this.collector.now);
        account.resetTracker.data.seen = [];
        account.resetTracker.data.count = null;
        account.resetTracker.data.notice = null;
        account.resetTracker.save();
        account.nextPollAt = 0;
        account.lastAttemptAt = null;
        account.failures = 0;
        try {
          fs.unlinkSync(path.join(account.home, 'usage-cache.json'));
        } catch {}
      }
    }
  }
  startLogin(id) {
    const account = this.account(id);
    if (this.login && ['starting', 'pending'].includes(this.login.status))
      throw new ControlError('Finish or cancel the current sign-in first.', 409);
    if (account.refreshing)
      throw new ControlError('This account is refreshing. Try again in a few seconds.', 409);
    account.loginPending = true;
    const flow = (this.login = {
      accountId: id,
      status: 'starting',
      expiresAt: Date.now() / 1000 + 600,
    });
    void this.requestDeviceCode(flow, account);
    return this.loginStatus();
  }
  async requestDeviceCode(flow, account) {
    try {
      flow.rpc = this.rpcFactory(this.config.codexBin, account.home, (notification) => {
        if (this.login !== flow) return;
        if (notification.method === 'account/login/completed') {
          const p = notification.params;
          if (!flow.loginId) {
            flow.completion = p;
            return;
          }
          if (p?.loginId === flow.loginId)
            this.finishLogin(
              p.success ? 'completed' : 'failed',
              p.success ? null : 'Sign-in did not complete. Try again.',
            );
        }
      });
      flow.startTimer = setTimeout(() => {
        if (this.login === flow)
          this.finishLogin('failed', 'Codex sign-in timed out. Check Linux connectivity.');
      }, this.config.timeoutSeconds * 1000);
      await flow.rpc.request('initialize', {
        clientInfo: { name: 'codex_usage_watch', version: '1.0.0' },
      });
      flow.rpc.send({ method: 'initialized', params: {} });
      const result = await flow.rpc.request('account/login/start', { type: 'chatgptDeviceCode' });
      if (this.login !== flow || flow.status !== 'starting') return this.loginStatus();
      const url = new URL(result.verificationUrl);
      if (
        url.protocol !== 'https:' ||
        !['auth.openai.com', 'chatgpt.com'].includes(url.hostname) ||
        url.username ||
        url.password ||
        typeof result.userCode !== 'string' ||
        result.userCode.length > 80 ||
        typeof result.loginId !== 'string'
      )
        throw new MonitorError('invalid_response');
      clearTimeout(flow.startTimer);
      Object.assign(flow, {
        status: 'pending',
        loginId: result.loginId,
        userCode: result.userCode,
        verificationUrl: url.href,
      });
      flow.timer = setTimeout(
        () => this.finishLogin('expired', 'Sign-in expired. Start again.'),
        600_000,
      );
      flow.rpc.child?.once('exit', () => {
        if (this.login === flow) this.finishLogin('failed', 'Codex sign-in stopped. Try again.');
      });
      if (flow.completion?.loginId === flow.loginId)
        this.finishLogin(flow.completion.success ? 'completed' : 'failed');
      return this.loginStatus();
    } catch (error) {
      if (this.login === flow)
        this.finishLogin(
          'failed',
          LOGIN_ERROR_TEXT[error.kind] ||
            'Could not start device sign-in. Check the Linux collector network/proxy and ChatGPT device-login settings.',
        );
      return this.loginStatus();
    }
  }
  cancelLogin() {
    this.finishLogin('cancelled');
    return this.loginStatus();
  }
  close() {
    this.cancelLogin();
  }
}
