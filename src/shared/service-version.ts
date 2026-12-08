export const releaseVersion = /^\d{1,8}\.\d{1,8}\.\d{1,8}$/;

export interface ServiceUpdateReceipt {
  version: string;
  state: 'installing' | 'installed' | 'failed';
  message?: string;
}

export function newerVersion(available: string, installed: string): boolean {
  const parse = (value: string) =>
    releaseVersion.test(value) ? value.split('.').map(Number) : null;
  const next = parse(available),
    current = parse(installed);
  if (!next || !current) return false;
  for (let i = 0; i < 3; i++) {
    if (next[i] !== current[i]) return next[i] > current[i];
  }
  return false;
}
