import { randomUUID } from 'node:crypto';
import {
  answerValues,
  messageAnswerText,
  messageFields,
  nativeQuestionRequest,
  type MessageQuestion,
  type QuestionAnswer,
  type QuestionPrompt,
} from '../shared/questions.js';
import { sanitize } from './redact.js';
import { AppServerRejection, type ActiveSessionRpc, type RpcId } from './app-server.js';

interface PendingQuestion {
  fields: QuestionPrompt['questions'];
  threadId: string;
  turnId: string;
  itemId?: string;
  native?: { id: RpcId; keys: string[] };
  sending?: boolean;
}

export class RunQuestions {
  private pending = new Map<string, PendingQuestion>();
  private seen = new Set<string>();
  constructor(
    private rpc: ActiveSessionRpc,
    private redact: (s: string) => string,
    private publish: (
      message:
        | { type: 'question'; prompt: QuestionPrompt }
        | { type: 'question-closed'; token: string; answered: boolean; itemId?: string },
    ) => void,
  ) {}

  private add(entry: PendingQuestion, blocking: boolean) {
    const token = randomUUID();
    this.pending.set(token, entry);
    this.publish({
      type: 'question',
      prompt: { token, blocking, questions: sanitize(entry.fields, this.redact) },
    });
  }

  open(id: RpcId, params: unknown, threadId: string | null, turnId: string | null) {
    const parsed = nativeQuestionRequest.safeParse(params);
    if (
      !parsed.success ||
      parsed.data.threadId !== threadId ||
      parsed.data.turnId !== turnId ||
      this.pending.size >= 16
    )
      return false;
    const request = parsed.data;
    if (request.itemId) {
      this.seen.add(request.itemId);
      for (const [token, prior] of this.pending) {
        if (!prior.native && prior.itemId === request.itemId) this.close(token, false);
      }
    }
    this.add(
      {
        threadId: request.threadId,
        turnId: request.turnId,
        itemId: request.itemId,
        fields: request.questions.map(({ id: _id, ...q }) => q),
        native: { id, keys: request.questions.map((q) => q.id) },
      },
      request.isBlocking,
    );
    return true;
  }

  openMessage(message: MessageQuestion, threadId: string, turnId: string) {
    if (this.seen.has(message.itemId) || this.pending.size >= 16) return false;
    this.seen.add(message.itemId);
    this.add({ itemId: message.itemId, threadId, turnId, fields: messageFields(message) }, false);
    return true;
  }

  async answer(submission: QuestionAnswer) {
    const entry = this.pending.get(submission.token);
    const values = entry && answerValues(entry.fields, submission);
    if (!entry || entry.sending || !values) return false;
    entry.sending = true;
    try {
      if (entry.native) {
        const answers = Object.fromEntries(
          entry.native.keys.map((key, i) => [key, { answers: [values[i]] }]),
        );
        await this.rpc.respond(entry.native.id, { result: { answers } });
      } else {
        const ack = await this.rpc.request('turn/steer', {
          threadId: entry.threadId,
          expectedTurnId: entry.turnId,
          input: [
            { type: 'text', text: messageAnswerText(entry.fields, values), text_elements: [] },
          ],
        });
        // An ambiguous acknowledgement must never credit an answer or
        // allow resending it to a different turn.
        if (ack?.turnId !== entry.turnId) {
          this.close(submission.token, false, entry);
          return false;
        }
      }
      // A matching acknowledgement after turn/completed is too late.
      return this.close(submission.token, true, entry);
    } catch (error) {
      // Only an explicit rejection permits a retry. A transport failure
      // leaves delivery uncertain, even if the same turn is still open.
      if (!entry.native && error instanceof AppServerRejection) entry.sending = false;
      else this.close(submission.token, false, entry);
      return false;
    }
  }

  private close(token: string, answered: boolean, entry = this.pending.get(token)) {
    if (!entry || this.pending.get(token) !== entry) return false;
    this.pending.delete(token);
    this.publish({ type: 'question-closed', token, answered, itemId: entry.itemId });
    return true;
  }
  resolved(id: RpcId, threadId: string) {
    for (const [token, entry] of this.pending)
      if (entry.native?.id === id && entry.threadId === threadId && !entry.sending)
        this.close(token, false);
  }

  clear(disconnected = false) {
    for (const [token, entry] of this.pending) {
      if (disconnected && entry.native && !entry.sending)
        void this.rpc
          .respond(entry.native.id, { error: { code: -32000, message: 'Dashboard disconnected' } })
          .catch(() => {});
      this.close(token, false, entry);
    }
    this.seen.clear();
  }
}
