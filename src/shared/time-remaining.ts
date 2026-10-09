// Time assessments are explicit assistant reports, not calculations from
// elapsed time or milestone counts. Ignore examples inside quotes/code blocks.
function extractReportedLine(message: string, label: 'Time remaining' | 'Next checkpoint in') {
  let fence: '`' | '~' | null = null;
  let assessment: string | null = null;
  const pattern = new RegExp(`^(?:\\*\\*)?${label}:(?:\\*\\*)?\\s+(.+)$`, 'i');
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
    const match = pattern.exec(trimmed);
    if (!match) continue;
    const value = match[1].replace(/^\*\*(.+)\*\*$/, '$1').trim();
    if (value) assessment = value.slice(0, 240);
  }
  return assessment;
}

export const extractTimeRemaining = (message: string) =>
  extractReportedLine(message, 'Time remaining');
export const extractNextCheckpointIn = (message: string) =>
  extractReportedLine(message, 'Next checkpoint in');
