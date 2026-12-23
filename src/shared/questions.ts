import { z } from 'zod';

const question = z.object({
  id: z.string().min(1).max(500),
  header: z.string().max(500),
  question: z.string().min(1).max(8000),
  isOther: z.boolean().default(false),
  isSecret: z.boolean().default(false),
  options: z
    .array(z.object({ label: z.string().min(1).max(2000), description: z.string().max(4000) }))
    .max(32)
    .nullish(),
});
export const nativeQuestionRequest = z.object({
  itemId: z.string().max(500).optional(),
  threadId: z.string(),
  turnId: z.string(),
  questions: z
    .array(question)
    .min(1)
    .max(3)
    .refine((items) => new Set(items.map((q) => q.id)).size === items.length),
  isBlocking: z.boolean().default(true),
});

// Asynchronous Codex questions arrive on the assistant message itself and have no RPC id.
export const messageQuestionSchema = z
  .object({
    itemId: z.string().min(1).max(500),
    questions: z
      .array(
        z.object({
          title: z.string().trim().min(1).max(8000),
          isSecret: z.boolean().optional(),
          options: z.array(z.string().min(1).max(2000)).max(32).nullish(),
        }),
      )
      .min(1)
      .max(16),
  })
  .refine((value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 12 * 1024);
export type MessageQuestion = z.infer<typeof messageQuestionSchema>;

export function messageFields(message: MessageQuestion): QuestionPrompt['questions'] {
  return message.questions.map((q) => ({
    header: '',
    question: q.title,
    isOther: true,
    isSecret: q.isSecret === true,
    options: q.options?.map((label) => ({ label, description: '' })),
  }));
}

export function messageAnswerText(fields: QuestionPrompt['questions'], values: string[]) {
  return fields.map((q, i) => q.question + '\n' + values[i]).join('\n\n');
}

export type NativeQuestions = z.infer<typeof nativeQuestionRequest>;
export interface QuestionPrompt {
  token: string;
  blocking: boolean;
  questions: Omit<NativeQuestions['questions'][number], 'id'>[];
}
export interface QuestionControl extends QuestionPrompt {
  route?: 'coordinator' | 'dot';
  executionId: string;
}

// Indices refer to the displayed request, so redacted labels can still be answered exactly.
export const questionAnswer = z.object({
  token: z.string().uuid(),
  answers: z
    .array(
      z.union([
        z.object({ option: z.number().int().nonnegative() }).strict(),
        z
          .object({
            text: z
              .string()
              .min(1)
              .max(8000)
              .refine((value) => !!value.trim()),
          })
          .strict(),
      ]),
    )
    .min(1)
    .max(16),
});
// A scoped decision reference is distinct from the native runner token.
export const decisionRef = z.string().regex(/^q-[0-9a-f]{32}$/);
export const decisionAnswers = questionAnswer.shape.answers.refine((answers) =>
  answers.every((a) => !('text' in a) || a.text.length <= 2000),
);
export type QuestionAnswer = z.infer<typeof questionAnswer>;

export function answerValues(
  questions: QuestionPrompt['questions'],
  submission: Pick<QuestionAnswer, 'answers'>,
) {
  if (submission.answers.length !== questions.length) return null;
  const values: string[] = [];
  for (const [index, question] of questions.entries()) {
    const answer = submission.answers[index];
    const value =
      'option' in answer
        ? question.options?.[answer.option]?.label
        : question.isOther || !question.options?.length
          ? answer.text
          : undefined;
    if (value === undefined) return null;
    values.push(value);
  }
  return values;
}
