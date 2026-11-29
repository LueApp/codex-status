import type { EventData } from '../shared/events.js';
import { extractNextCheckpointIn, extractTimeRemaining } from '../shared/time-remaining.js';

export function progressEvent(
  rawText: string,
  redact = (text: string) => text,
): Extract<EventData, { kind: 'progress' }> {
  const text = redact(rawText);
  const timeRemaining = extractTimeRemaining(text);
  const nextCheckpointIn = extractNextCheckpointIn(text);
  return {
    kind: 'progress',
    text: text.slice(0, 8000),
    ...(timeRemaining ? { timeRemaining } : {}),
    ...(nextCheckpointIn ? { nextCheckpointIn } : {}),
  };
}
