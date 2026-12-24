import { useState } from 'react';
import type { ArtifactReview, AttachmentDecision } from '../shared/artifact-handoff.js';
import { useApiClient } from './ApiContext.js';

type Reference = Pick<ArtifactReview, 'group' | 'project' | 'retryId' | 'session'>;

// Only the direct, signed-in operator gets pending references. Never turn a
// task review, model response or previously viewed proposal into consent.
export function ArtifactApproval({
  reference,
  disabled,
}: {
  reference: Reference;
  disabled: boolean;
}) {
  const { api, isLocalConnection } = useApiClient();
  const [review, setReview] = useState<ArtifactReview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!isLocalConnection()) return null;
  const { group, project, retryId, session } = reference;
  async function decide(action: AttachmentDecision['action']) {
    const ref = { group, project, retryId };
    const decision: AttachmentDecision =
      action === 'inspect'
        ? { ...ref, action }
        : { ...ref, action, fingerprint: review!.fingerprint };
    setBusy(true);
    setError('');
    try {
      const next = await api<ArtifactReview>('/api/coordination/dot-attachment-review', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(decision),
      });
      if (
        next.session !== session ||
        next.group !== group ||
        next.retryId !== retryId ||
        next.project !== project
      )
        throw Error('Selection changed');
      setReview(next);
    } catch {
      setReview(undefined);
      setError('Transfer unavailable or changed. Inspect again before deciding.');
    } finally {
      setBusy(false);
    }
  }
  const receipt = review?.receipt;
  const source = review?.source;
  const blocked = busy || disabled;
  return (
    <div className="workflow-permission" role="group" aria-label="Artifact transfer">
      <button disabled={blocked} onClick={() => void decide('inspect')}>
        Inspect transfer
      </button>{' '}
      <code>{retryId}</code>
      {error && <p role="alert">{error}</p>}
      {review && receipt && source && (
        <>
          <p>
            <strong>
              <bdi>{receipt.name}</bdi>
            </strong>{' '}
            · {receipt.size} bytes · version {receipt.version}
          </p>
          {source.kind === 'selected-attachment' ? (
            <p>
              Selected chat message <code>{source.messageId}</code> · attachment{' '}
              <code>{source.attachmentId}</code>
            </p>
          ) : (
            <p>
              Task <code>{source.taskId}</code> · report {source.reportSeq}{' '}
              <code>{source.reportId}</code> · Done {source.reviewSeq}{' '}
              <code>{source.reviewId}</code> · commit <code>{source.sourceRevision}</code>
            </p>
          )}
          <p>
            Library item <code>{receipt.artifactId}</code> · backing file{' '}
            <code>{receipt.fileId}</code>
          </p>
          <p>
            SHA-256 <code>{receipt.sha256}</code>
          </p>
          <p>
            Send to {project} on {review.machine} · {review.collectorId} · worker{' '}
            <code>{session}</code> · permission version {review.version} ·{' '}
            <code>{review.workspace}</code>
          </p>
          <small>
            Fingerprint <code>{review.fingerprint}</code>
          </small>
          <p>
            {review.state} · expires {new Date(review.expiresAt).toLocaleString()}
          </p>
          {review.state === 'pending' && (
            <>
              <button disabled={blocked} onClick={() => void decide('approve')}>
                Approve this file for this worker
              </button>{' '}
              <button disabled={blocked} onClick={() => void decide('reject')}>
                Reject transfer
              </button>
            </>
          )}
          {review.state === 'approved' && (
            <button disabled={blocked} onClick={() => void decide('revoke')}>
              Revoke before publication
            </button>
          )}
        </>
      )}
    </div>
  );
}
