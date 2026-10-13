import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { FastifyRequest } from 'fastify';

const execute = promisify(execFile);
const readerPath = fileURLToPath(
  new URL('../../native-dist/clipboard-read-' + process.arch, import.meta.url),
);
export class ClipboardError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}
export interface ClipboardReader {
  available: boolean;
  read(): Promise<{ paths: string[]; backend: string }>;
}
export function localClipboardRequest(req: FastifyRequest) {
  let host = '';
  try {
    host = new URL('http://' + req.headers.host).hostname;
  } catch {
    return false;
  }
  return (
    ['127.0.0.1', 'localhost', '[::1]'].includes(host) &&
    ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.ip) &&
    !['x-codex-remote-internal', 'forwarded', 'x-forwarded-for', 'cf-connecting-ip'].some(
      (name) => req.headers[name],
    )
  );
}
export function clipboardFilePaths(text: string) {
  if (Buffer.byteLength(text) > 256 * 1024)
    throw new ClipboardError('Too many copied paths. Copy fewer files.');
  const paths = new Set<string>();
  for (const line of text.split(/\r\n|\n|\r/)) {
    if (!/^file:\/\//i.test(line.trim())) continue;
    try {
      const uri = new URL(line.trim());
      if (uri.search || uri.hash || uri.username || uri.password) continue;
      const path = fileURLToPath(uri);
      if (/[\0\r\n]/.test(path) || path.length > 4096) continue;
      paths.add(path);
    } catch {
      /* A malformed or nonlocal URI is not a local file path. */
    }
    if (paths.size > 1000) throw new ClipboardError('Copy up to 1,000 paths at a time.');
  }
  return [...paths];
}

// The service can start before login. Read the desktop environment on demand so
// a later login supplies fresh Wayland/X11 connection values without restarting Codex.
export async function clipboardEnvironment() {
  const env = { ...process.env };
  try {
    const { stdout } = await execute('systemctl', ['--user', 'show-environment'], {
      encoding: 'utf8',
      timeout: 1000,
      maxBuffer: 256 * 1024,
    });
    for (const line of stdout.split('\n')) {
      const match = /^(DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|XDG_RUNTIME_DIR)=(.*)$/.exec(line);
      if (!match) continue;
      let value = match[2];
      if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
      if (value && !/[\0\r\n]/.test(value)) env[match[1]] = value;
    }
  } catch {
    /* Direct development/manual runs can use their inherited desktop environment. */
  }
  return env;
}

export class NativeClipboard implements ClipboardReader {
  readonly available: boolean;
  private reading = false;
  constructor(
    private readonly options: {
      path?: string;
      environment?: () => Promise<NodeJS.ProcessEnv>;
    } = {},
  ) {
    this.available = process.platform === 'linux' && existsSync(options.path ?? readerPath);
  }
  async read() {
    if (!this.available)
      throw new ClipboardError(
        'Clipboard path paste is unavailable on this service. Update the Linux service.',
        503,
      );
    if (this.reading)
      throw new ClipboardError('A clipboard read is already in progress. Try again.', 429);
    this.reading = true;
    try {
      const env = await (this.options.environment ?? clipboardEnvironment)();
      const backends = [env.WAYLAND_DISPLAY ? 'wayland' : '', env.DISPLAY ? 'x11' : ''].filter(
        Boolean,
      );
      for (const backend of backends) {
        try {
          const { stdout } = await execute(this.options.path ?? readerPath, [backend], {
            env,
            encoding: 'utf8',
            timeout: 3500,
            maxBuffer: 256 * 1024,
            killSignal: 'SIGKILL',
          });
          const paths = clipboardFilePaths(stdout);
          if (!paths.length)
            throw new ClipboardError(
              'No copied-file paths found. Copy files or folders normally with Ctrl+C, then try Ctrl+Shift+V.',
            );
          return { paths, backend };
        } catch (error) {
          if (error instanceof ClipboardError) throw error;
          if ((error as { code?: unknown }).code === 2)
            throw new ClipboardError('Too many copied paths. Copy fewer files.');
        }
      }
      throw new ClipboardError(
        'Desktop clipboard access is unavailable. Use the service on the computer where you copied the files, after logging into its desktop.',
        503,
      );
    } finally {
      this.reading = false;
    }
  }
}
