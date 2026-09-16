// Strip only the recognizable footer inserted by this launcher. Session previews
// may be truncated before the closing tag, so recognize the opening plus header.
const reportingFooter =
  '\n\n<codex_status_reporting>\nCodex Status reporting instructions for the user request above:';
export function userPrompt(text: string, truncatedPreview = false) {
  const normalized = text.replace(/\r\n/g, '\n');
  const marker = normalized.lastIndexOf(reportingFooter);
  const ownFooter =
    marker >= 0 && (truncatedPreview || normalized.trimEnd().endsWith('</codex_status_reporting>'));
  return (ownFooter ? normalized.slice(0, marker) : normalized).trim();
}
export function promptTitle(prompt: string) {
  const first =
    userPrompt(prompt)
      .split(/\r?\n/)
      .find((line) => line.trim()) ?? '';
  const text = first
    .replace(/^\s{0,3}#{1,6}\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(text);
  return chars.length > 100 ? chars.slice(0, 99).join('') + '…' : text;
}
export function sessionTitle(name: unknown, preview: unknown) {
  const explicit = typeof name === 'string' ? userPrompt(name) : '';
  return explicit
    ? explicit.slice(0, 500)
    : promptTitle(typeof preview === 'string' ? preview : '') || 'Untitled session';
}
