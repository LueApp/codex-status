import { z } from 'zod';
import { attachmentReceipt } from '../../src/shared/artifact-handoff.js';

const reviewed = attachmentReceipt.extend({
  sourceRevision: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
});
const providerRecord = reviewed.extend({
  reviewState: z.enum(['draft', 'reviewed', 'superseded']),
});

// Dot-side metadata check for the exact reviewed report, before the official
// helper downloads anything. Never select by filename, order or newest version.
// Chat selections have separate message provenance and do not use this index.
export function matchReviewed(receipt: unknown, records: unknown) {
  const result = reviewed.parse(receipt);
  const inventory = z.array(providerRecord).parse(records);
  const matches = inventory.filter(
    (a) => a.artifactId === result.artifactId && a.version === result.version,
  );
  if (matches.length !== 1)
    throw new Error(matches.length ? 'Ambiguous artifact version' : 'Missing artifact version');
  const item = matches[0];
  if (item.reviewState !== 'reviewed') throw new Error('Artifact version is not reviewed');
  if (
    item.fileId !== result.fileId ||
    item.name !== result.name ||
    item.sourceRevision !== result.sourceRevision ||
    item.sha256 !== result.sha256 ||
    item.size !== result.size
  )
    throw new Error('Inconsistent provider record');
  return item;
}
