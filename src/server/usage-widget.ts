import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const installer = fileURLToPath(
  new URL('../../native-dist/usage-widget/install.py', import.meta.url),
);

// The service can launch only the widget installer bundled with its own runtime.
export function installedUsageWidget() {
  if (
    process.platform !== 'linux' ||
    installer !==
      resolve(homedir(), '.local/lib/codex-status/native-dist/usage-widget/install.py') ||
    !existsSync(installer) ||
    !existsSync('/usr/bin/python3')
  )
    return;
  let changing = false;
  return async (action: 'enable' | 'disable') => {
    if (changing) return { ok: false, message: 'A desktop widget change is already in progress.' };
    changing = true;
    const env: NodeJS.ProcessEnv = {};
    for (const key of [
      'PATH',
      'HOME',
      'LANG',
      'XDG_RUNTIME_DIR',
      'DBUS_SESSION_BUS_ADDRESS',
      'DISPLAY',
      'WAYLAND_DISPLAY',
      'XAUTHORITY',
    ])
      if (process.env[key]) env[key] = process.env[key];
    try {
      const result = await run('/usr/bin/python3', ['-I', installer, action], {
        env,
        timeout: 25000,
        maxBuffer: 8000,
      });
      return { ok: true, message: result.stdout.trim() };
    } catch (error) {
      const detail = (error as { stderr?: string }).stderr?.trim();
      return {
        ok: false,
        message:
          detail ||
          'The desktop widget could not be configured. Check the graphical session on the service machine.',
      };
    } finally {
      changing = false;
    }
  };
}
