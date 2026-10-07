import type { EventData } from '../shared/events.js';
import { extractTimeRemaining } from '../shared/time-remaining.js';

export function progressEvent(rawText: string, redact = (text: string) => text): EventData {
  const text = redact(rawText);
  const timeRemaining = extractTimeRemaining(text);
  return {
    kind: 'progress',
    text: text.slice(0, 8000),
    ...(timeRemaining ? { timeRemaining } : {}),
  };
}
