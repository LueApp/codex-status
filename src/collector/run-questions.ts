import { randomUUID } from 'node:crypto';
import {
  answerValues,
  nativeQuestionRequest,
  type NativeQuestions,
  type QuestionAnswer,
  type QuestionPrompt,
} from '../shared/questions.js';
import { sanitize } from './redact.js';
import type { ActiveSessionRpc, RpcId } from './app-server.js';

export class RunQuestions {
  private pending = new Map<string, { rpcId: RpcId; request: NativeQuestions }>();
  constructor(
    private rpc: ActiveSessionRpc,
    private redact: (s: string) => string,
    private publish: (
      message:
        | { type: 'question'; prompt: QuestionPrompt }
        | { type: 'question-closed'; token: string; answered: boolean },
    ) => void,
  ) {}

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
    const token = randomUUID();
    this.pending.set(token, { rpcId: id, request });
    this.publish({
      type: 'question',
      prompt: {
        token,
        blocking: request.isBlocking,
        questions: request.questions.map(({ id: _id, ...q }) => sanitize(q, this.redact)),
      },
    });
    return true;
  }

  async answer(submission: QuestionAnswer) {
    const entry = this.pending.get(submission.token);
    const values = entry && answerValues(entry.request.questions, submission);
    if (!entry || !values) return false;
    this.pending.delete(submission.token);
    try {
      const answers = Object.fromEntries(
        entry.request.questions.map((q, i) => [q.id, { answers: [values[i]] }]),
      );
      await this.rpc.respond(entry.rpcId, { result: { answers } });
      this.publish({ type: 'question-closed', token: submission.token, answered: true });
      return true;
    } catch {
      this.publish({ type: 'question-closed', token: submission.token, answered: false });
      return false;
    }
  }

  resolved(id: RpcId, threadId: string) {
    for (const [token, entry] of this.pending) {
      if (entry.rpcId === id && entry.request.threadId === threadId) {
        this.pending.delete(token);
        this.publish({ type: 'question-closed', token, answered: false });
      }
    }
  }

  clear(disconnected = false) {
    for (const [token, entry] of this.pending) {
      if (disconnected)
        void this.rpc
          .respond(entry.rpcId, { error: { code: -32000, message: 'Dashboard disconnected' } })
          .catch(() => {});
      this.publish({ type: 'question-closed', token, answered: false });
    }
    this.pending.clear();
  }
}
