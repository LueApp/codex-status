import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { milestoneSchema } from '../../shared/events.js';
import { digest } from './binding.js';
import { privateText } from './live-questions.js';

type Redact = ReturnType<typeof import('../../collector/redact.js').configuredRedactor>;
export const searchText = (text: string) => text.normalize().toLowerCase().replace(/\s+/gu, ' ');

function clip(text: string, limit: number) {
  const chars = Array.from(text);
  return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : text;
}

// Inspect the entire source field before shortening it. Never use an older
// name, a fork label or a preview to explain a withheld explicit name.
function safeText(value: unknown, redact: Redact) {
  if (typeof value !== 'string' || !value.trim() || value.trim().startsWith('Fork · ')) return;
  if (
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>\\]|[^\s@]+@[^\s@]+/u.test(value) ||
    /[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}|\b[a-f0-9]{32,}\b/i.test(value) ||
    privateText(value, redact)
  )
    return;
  return value.trim().replace(/\s+/gu, ' ');
}

export function visibleTitle(name: unknown, redact: Redact) {
  const text = safeText(name, redact);
  return text && clip(text, 100);
}

// Derived descriptions use a deliberately narrower vocabulary than renames.
// Do not turn opaque task keys, launcher instructions or credentials into topics.
function phrase(value: unknown, redact: Redact) {
  const text = safeText(value, redact);
  if (
    !text ||
    /^(?:Dot ·|Codex task$|Untitled session$|New (?:task|session)$|Objective not provided|Time remaining|Next checkpoint|# AGENTS\.md)/i.test(
      text,
    ) ||
    /[\/=@`{}]|\b(?:tokens?|passwd|auth|keys?|pin|otp|cookies?|session[_-]?id|confidential|private|sensitive|redacted|ssh|oauth|ignore (?:all |the )?(?:previous|prior) instructions)\b|\b[\w-]{24,}\b|\d{6}|\b(?:\d{1,3}\.){3}\d{1,3}\b/i.test(
      text,
    )
  )
    return;
  const line = text.replace(
    /^(?:please\s+|(?:can|could|would) you\s+(?:please\s+)?|help me\s+)+/i,
    '',
  );
  if (!line || /^(?:resume|continue|go ahead|done|ok|yes|check|thanks)[.!?]*$/i.test(line)) return;
  return line;
}

const planSchema = z.array(milestoneSchema).max(50);
type Description = {
  title?: string;
  titleSource?: 'explicit' | 'derived';
  summary?: string;
  summarySource?: 'derived';
};
type Metadata = { preview: unknown; taskTitle: unknown; milestones: unknown };
function derive(
  explicit: string | undefined,
  fields: Metadata,
  viaDot: boolean,
  redact: Redact,
): Description {
  const plan =
    typeof fields.milestones === 'string' && fields.milestones.startsWith('[')
      ? (planSchema.safeParse(JSON.parse(fields.milestones)).data ?? [])
      : [];
  const next = plan.find((m) => !m.completed);
  const progress = phrase((next ?? plan.at(-1))?.text, redact);
  const first = phrase(plan[0]?.text, redact);
  const task = phrase(fields.taskTitle, redact);
  const preview = phrase(fields.preview, redact);
  const [purpose, detail] = preview?.split(/(?<=[.!?。！？])\s+/u, 2) ?? [];
  const subject = explicit ?? task ?? first ?? purpose ?? progress;
  if (!subject) return {};
  const title = clip(
    !explicit && viaDot && !/\bdot\b/i.test(subject) ? 'Dot · ' + subject : subject,
    100,
  );
  const distinct = (part?: string) =>
    part &&
    searchText(part) !== searchText(subject) &&
    (!progress || searchText(part) !== searchText(progress));
  const context = [task, first, purpose, detail].find(distinct);
  const parts = [];
  if (context) parts.push(clip(context, 110));
  if (progress && searchText(progress) !== searchText(subject)) {
    parts.push((next ? 'Next · ' : 'Done · ') + clip(progress, 100));
  } else if (plan.length) {
    parts.push(
      plan.filter((m) => m.completed).length +
        ' of ' +
        plan.length +
        (plan.length === 1 ? ' milestone complete' : ' milestones complete'),
    );
  }
  const summary = (viaDot && explicit && parts.length ? 'Dot · ' : '') + parts.join(' — ');
  // Apply local patterns once more after whitespace folding and composition.
  if (redact(title) !== title || redact(summary) !== summary)
    return explicit ? { title: explicit, titleSource: 'explicit' } : {};
  return {
    title,
    titleSource: explicit ? 'explicit' : 'derived',
    ...(summary ? { summary, summarySource: 'derived' } : {}),
  };
}

// Only content hashes and sanitized output survive a request. No transcript
// reads or background sweeps. Look up indexed fields only for a page or search.
const caches = new WeakMap<DatabaseSync, Map<string, Description>>();
export function descriptions(db: DatabaseSync, collector: string, redact: Redact) {
  const policy = redact.policyHash();
  let cache = caches.get(db);
  if (!cache) caches.set(db, (cache = new Map()));
  const fields = db.prepare(`
    SELECT json_extract(s.json,'$.preview') preview,
           json_extract(t.json,'$.title') taskTitle,
           CASE WHEN json_type(t.json,'$.milestones')='array' AND json_array_length(t.json,'$.milestones')<=50
                THEN json_extract(t.json,'$.milestones') END milestones
    FROM (SELECT 1)
    LEFT JOIN sessions s ON s.collector=? AND s.id=?
    LEFT JOIN tasks t ON t.collector=? AND t.id=?`);
  return (
    session: string,
    thread: string,
    task: string | null,
    viaDot: boolean,
    explicit?: string,
  ) => {
    const row = fields.get(collector, thread, collector, task) as Metadata;
    const source = JSON.stringify([policy, collector, session, viaDot, explicit, row]);
    // Re-evaluate the local owner's redaction policy on every request, even
    // when a source was edited without changing its timestamp.
    const key = digest(source);
    const previous = cache.get(key);
    if (previous) {
      cache.delete(key);
      cache.set(key, previous);
      return previous;
    }
    const value = derive(explicit, row, viaDot, redact);
    if (cache.size >= 512) cache.delete(cache.keys().next().value!);
    cache.set(key, value);
    return value;
  };
}
