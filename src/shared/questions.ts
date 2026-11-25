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
  threadId: z.string(),
  turnId: z.string(),
  questions: z
    .array(question)
    .min(1)
    .max(3)
    .refine((items) => new Set(items.map((q) => q.id)).size === items.length),
  isBlocking: z.boolean().default(true),
});

export type NativeQuestions = z.infer<typeof nativeQuestionRequest>;
export interface QuestionPrompt {
  token: string;
  blocking: boolean;
  questions: Omit<NativeQuestions['questions'][number], 'id'>[];
}
export interface QuestionControl extends QuestionPrompt {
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
    .max(3),
});
export type QuestionAnswer = z.infer<typeof questionAnswer>;

export function answerValues(questions: QuestionPrompt['questions'], submission: QuestionAnswer) {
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
