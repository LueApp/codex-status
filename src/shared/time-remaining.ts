// A time assessment is an explicit assistant report, not a calculation from
// elapsed time or milestone counts. Ignore examples inside quotes/code blocks.
export function extractTimeRemaining(message: string): string | null {
  let fence: '`' | '~' | null = null;
  let assessment: string | null = null;
  for (const line of message.split(/\r?\n/)) {
    const trimmed = line.trim();
    const marker = /^(`{3,}|~{3,})/.exec(trimmed)?.[0];
    if (marker) {
      const kind = marker[0] as '`' | '~';
      if (!fence) fence = kind;
      else if (fence === kind) fence = null;
      continue;
    }
    if (fence || trimmed.startsWith('>')) continue;
    const match = /^(?:\*\*)?Time remaining:(?:\*\*)?\s+(.+)$/i.exec(trimmed);
    if (!match) continue;
    const value = match[1].replace(/^\*\*(.+)\*\*$/, '$1').trim();
    if (value) assessment = value.slice(0, 240);
  }
  return assessment;
}
