const key = (service: string) => `codex-status-recent-directories:${service}`;
const validPath = (path: unknown): path is string =>
  typeof path === 'string' && (path.startsWith('/') || path === '~' || path.startsWith('~/'));

export function recentDirectories(service: string): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key(service)) ?? '[]');
    return Array.isArray(value) ? value.filter(validPath).slice(0, 8) : [];
  } catch {
    return [];
  }
}

export function rememberDirectory(service: string, path: string) {
  if (!validPath(path)) return;
  try {
    localStorage.setItem(
      key(service),
      JSON.stringify([path, ...recentDirectories(service).filter((item) => item !== path)].slice(0, 8)),
    );
  } catch {
    /* Storage is optional. */
  }
}
