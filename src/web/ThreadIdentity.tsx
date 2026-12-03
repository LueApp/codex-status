import { useApiClient } from './ApiContext.js';
import { CopyButton } from './CopyButton.js';

export function ThreadIdentity({
  threadId,
  machine,
  collector,
  cwd,
}: {
  threadId?: string | null;
  machine: string;
  collector: string;
  cwd?: string | null;
}) {
  const { connectionScope } = useApiClient();
  const reference = threadId
    ? JSON.stringify(
        { threadId, service: connectionScope(), machine, collector, ...(cwd ? { cwd } : {}) },
        null,
        2,
      )
    : '';
  return (
    <div className="thread-identity">
      <span>Codex thread ID</span> <code>{threadId || 'Not available yet'}</code>{' '}
      <CopyButton text={threadId ?? ''} label="Copy Codex thread ID" />{' '}
      <CopyButton
        text={reference}
        label="Copy coordinator reference"
        caption="Copy coordinator reference"
      />
    </div>
  );
}
