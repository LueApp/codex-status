import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { boundedLines } from './adapter.js';

// thread/read returns the entire stored conversation, including tool output and
// images, before the catalog selects a small dashboard page. Long sessions
// routinely exceed 16 MiB. Keep a finite transport bound independent of page size.
export const CATALOG_RESPONSE_LIMIT = 128 * 1024 * 1024;
const ACTIVE_RESPONSE_LIMIT = 16 * 1024 * 1024;

export function codexEnvironment(env: NodeJS.ProcessEnv = process.env) {
  const result = { ...env };
  for (const key of Object.keys(result))
    if (
      /^(COLLECTOR_|CF_|DASHBOARD_|VIEWER_|REMOTE_|RELAY_|SESSION_SECRET|SPOOL_PATH|REDACTION_FILE|CODEX_STATUS_(?:CREATION|REPORTING|ASSIGNED_GROUP|REPORT_TARGET|DOT_PERMISSION|METERED_UNTIL|FAST_IDENTITY|PAID_FAST_UNTIL)$)/.test(
        key,
      )
    )
      delete result[key];
  return result;
}

// A JSON-RPC error response is distinct from an interrupted transport or a lost reply.
export class AppServerRejection extends Error {}
export type RpcId = number | string;

/** A writable App Server connection owned by one monitored run. */
export class ActiveSessionRpc {
  constructor(private readonly responseLimit = ACTIVE_RESPONSE_LIMIT) {}
  private process: ChildProcessWithoutNullStreams | null = null;
  private nextId = 0;
  private pending = new Map<
    number,
    {
      resolve: (value: any) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  onNotification: (method: string, params: any) => void = () => {};

  onQuestion?: (id: RpcId, params: unknown) => boolean;
  onDisconnect?: (message: string) => void;

  async connect(reportConfig?: string, workspace?: string) {
    if (this.process) return;
    const args = ['app-server', '--listen', 'stdio://'];
    if (reportConfig) args.push('-c', reportConfig);
    if (this.onQuestion) args.push('-c', 'features.default_mode_request_user_input=true');
    const child = spawn('codex', args, {
      // In workspace-write mode native commands resolve the default writable
      // root from the server process directory, even if a command supplies cwd.
      cwd: workspace,
      env: codexEnvironment(),
      stdio: 'pipe',
    });
    this.process = child;
    child.stderr.resume();
    child.stdin.on('error', () => this.close());
    child.on('error', () => this.close());
    child.on('close', () => {
      if (this.process === child) this.close();
    });
    void (async () => {
      try {
        for await (const line of boundedLines(child.stdout, this.responseLimit)) {
          if (line === null) {
            this.close(
              `Codex App Server message exceeds the ${this.responseLimit / 1024 / 1024} MiB response limit`,
            );
            break;
          }
          if (!line) continue;
          let message: any;
          try {
            message = JSON.parse(line);
          } catch {
            continue;
          }
          if (message.id !== undefined && typeof message.method === 'string') {
            if (
              message.method === 'item/tool/requestUserInput' &&
              this.onQuestion?.(message.id, message.params)
            )
              continue;
            await this.respond(message.id, {
              error: {
                code: -32601,
                message: 'Interactive request is not supported by Codex Status',
              },
            });
          } else if (Number.isInteger(message.id) && this.pending.has(message.id)) {
            const waiter = this.pending.get(message.id)!;
            clearTimeout(waiter.timer);
            this.pending.delete(message.id);
            if (message.error)
              waiter.reject(
                new AppServerRejection(
                  String(message.error.message ?? 'App Server request failed').slice(0, 500),
                ),
              );
            else waiter.resolve(message.result);
          } else if (typeof message.method === 'string') {
            this.onNotification(message.method, message.params ?? {});
          }
        }
      } catch {
        this.close();
      }
    })();
    await this.request('initialize', {
      clientInfo: { name: 'codex_status', version: '0.7.0' },
      capabilities: { experimentalApi: true },
    });
    child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
  }

  respond(id: RpcId, payload: { result: unknown } | { error: { code: number; message: string } }) {
    const child = this.process;
    if (!child) return Promise.reject(new Error('Codex App Server is disconnected'));
    return new Promise<void>((resolve, reject) => {
      child.stdin.write(JSON.stringify({ id, ...payload }) + '\n', (err) =>
        err ? reject(err) : resolve(),
      );
    });
  }

  request(method: string, params: unknown): Promise<any> {
    if (!this.process) return Promise.reject(new Error('Codex App Server is disconnected'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex App Server ${method} request timed out after 30 seconds`));
      }, 30000);
      this.pending.set(id, { resolve, reject, timer });
      this.process!.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }

  close(message = 'Codex App Server disconnected') {
    const child = this.process;
    this.process = null;
    if (child) this.onDisconnect?.(message);
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(message));
    }
    this.pending.clear();
    child?.kill('SIGTERM');
  }
}

// Only read methods are permitted. This client cannot start/resume work or write config.
export class CatalogRpc {
  private process: ChildProcessWithoutNullStreams | null = null;
  private nextId = 0;
  private pending = new Map<
    number,
    {
      resolve: (value: any) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  constructor(private env = codexEnvironment()) {}
  async connect(cwd?: string) {
    if (this.process) return;
    const child = spawn('codex', ['app-server', '--listen', 'stdio://'], {
      env: this.env,
      cwd,
      stdio: 'pipe',
    });
    this.process = child;
    child.stderr.resume(); // Never relay server diagnostics or request payloads into dashboard logs.
    child.stdin.on('error', () => this.close());
    child.on('error', () => this.close());
    child.on('close', () => {
      if (this.process === child) this.close();
    });
    void (async () => {
      try {
        for await (const line of boundedLines(child.stdout, CATALOG_RESPONSE_LIMIT)) {
          if (line === null) {
            this.close(
              `Stored history exceeds the ${CATALOG_RESPONSE_LIMIT / 1024 / 1024} MiB response limit`,
            );
            break;
          }
          let message: any;
          try {
            message = JSON.parse(line);
          } catch {
            continue;
          }
          const waiter = this.pending.get(message.id);
          if (waiter) {
            clearTimeout(waiter.timer);
            this.pending.delete(message.id);
            if (message.error) waiter.reject(new Error('Codex could not read this stored session'));
            else waiter.resolve(message.result);
          } else if (message.id !== undefined && message.method) {
            child.stdin.write(
              JSON.stringify({
                id: message.id,
                error: { code: -32601, message: 'Read-only catalog client' },
              }) + '\n',
            );
          }
        }
      } catch {
        this.close();
      }
    })();
    await this.request('initialize', {
      clientInfo: { name: 'codex_status_catalog', version: '0.2.0' },
      capabilities: { experimentalApi: true },
    });
    child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
  }
  request(
    method:
      | 'initialize'
      | 'thread/list'
      | 'thread/read'
      | 'thread/turns/list'
      | 'thread/items/list'
      | 'account/read'
      | 'account/rateLimits/read'
      | 'configRequirements/read'
      | 'experimentalFeature/list'
      | 'model/list'
      | 'config/read',
    params: unknown,
  ): Promise<any> {
    if (
      ![
        'initialize',
        'thread/list',
        'thread/read',
        'thread/turns/list',
        'thread/items/list',
        'account/read',
        'account/rateLimits/read',
        'configRequirements/read',
        'experimentalFeature/list',
        'model/list',
        'config/read',
      ].includes(method)
    )
      return Promise.reject(new Error('Read-only catalog method required'));
    // Catalog callers cannot request a credential refresh or extra credit details.
    if (method === 'account/read') params = { refreshToken: false };
    if (method === 'account/rateLimits/read') params = { excludeResetCreditDetails: true };
    if (!this.process) return Promise.reject(new Error('Catalog is disconnected'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Codex history request timed out'));
        this.close();
      }, 15000);
      this.pending.set(id, { resolve, reject, timer });
      this.process!.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }
  close(message = 'Codex history reader disconnected') {
    const child = this.process;
    this.process = null;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error(message));
    }
    this.pending.clear();
    child?.kill('SIGTERM');
  }
}
