import { readFileSync } from 'node:fs';

// Linux process start ticks plus boot ID distinguish a surviving launcher from
// a reused PID. Wall-clock heartbeats alone cannot establish death after sleep.
export function launcherIdentity(pid: number): string | null {
  if (process.platform !== 'linux') return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat
      .slice(stat.lastIndexOf(')') + 2)
      .trim()
      .split(/\s+/);
    const started = fields[19]; // /proc stat field 22; fields starts at state (3).
    if (['Z', 'X', 'x'].includes(fields[0]) || !/^\d+$/.test(started ?? '')) return null;
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    return boot ? `${boot}:${started}` : null;
  } catch {
    // Older installations and systems without /proc retain lease recovery.
    return null;
  }
}
