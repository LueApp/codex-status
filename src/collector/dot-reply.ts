// Capture only declared final answers. Commentary and async questions may be
// posted on the same turn, even after its last answer.
export function isFinalReply(item: any): boolean {
  return (
    item?.type === 'agentMessage' &&
    ['final', 'final_answer'].includes(item.phase) &&
    item.delivery !== 'async' &&
    !item.questions?.length &&
    typeof item.text === 'string'
  );
}

// Run all redaction on the entire message before splitting it into pages.
// A token can cross a page boundary.
export function cleanReply(raw: string, redact: (s: string) => string) {
  return redact(raw)
    .replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43,}(?![A-Za-z0-9_-])/g, '[REDACTED]')
    .trim();
}
