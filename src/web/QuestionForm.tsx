import { useId, useState } from 'react';
import type { Task } from '../shared/events.js';
import {
  answerValues,
  messageAnswerText,
  messageFields,
  type MessageQuestion,
  type QuestionAnswer,
  type QuestionControl,
} from '../shared/questions.js';
import { useApiClient } from './ApiContext.js';

export function TaskQuestions({
  task,
  canControlRun,
  onFollowUp,
}: {
  task: Task;
  canControlRun: boolean;
  onFollowUp?: (text?: string) => void;
}) {
  if (canControlRun && task.questionControl)
    return <QuestionForm key={task.questionControl.token} control={task.questionControl} />;
  if (task.status === 'review' && task.endedAt && task.replyQuestion && onFollowUp)
    return (
      <QuestionForm
        key={task.replyQuestion.itemId}
        saved={task.replyQuestion}
        onFollowUp={onFollowUp}
      />
    );
  return null;
}

function QuestionForm(
  props:
    { control: QuestionControl } | { saved: MessageQuestion; onFollowUp: (text: string) => void },
) {
  const control = 'control' in props ? props.control : undefined;
  const fields = 'saved' in props ? messageFields(props.saved) : props.control.questions;
  const { api, isAvailable } = useApiClient();
  const group = useId();
  const [choices, setChoices] = useState<Record<number, number>>({});
  const [texts, setTexts] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');
  const answers: QuestionAnswer['answers'] = fields.map((q, i) =>
    q.options?.length && choices[i] !== -1 ? { option: choices[i] } : { text: texts[i] ?? '' },
  );
  const ready = answers.every((a) => ('option' in a ? Number.isInteger(a.option) : a.text.trim()));
  if (sent) return <p role="status">Answer sent to Codex.</p>;
  return (
    <form
      className="codex-questions"
      aria-label="Questions from Codex"
      onSubmit={async (event) => {
        event.preventDefault();
        if (!ready || busy || !isAvailable()) return;
        if ('saved' in props) {
          const values = answerValues(fields, { answers });
          if (values) props.onFollowUp(messageAnswerText(fields, values));
          return;
        }
        const { control } = props;
        setBusy(true);
        setError('');
        try {
          await api(`/api/executions/${control.executionId}/answer`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: control.token, answers }),
          });
          setTexts({});
          setSent(true);
        } catch (cause) {
          setError((cause as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <h3>{control?.blocking ? 'Codex is waiting for your answer' : 'Question from Codex'}</h3>
      {control?.route && (
        <p>
          {control.route === 'coordinator'
            ? 'Sent to the coordinator for review.'
            : 'Available to Dot for review.'}{' '}
          You can still answer here.
        </p>
      )}
      {control && !control.blocking && <p>Codex can keep working while you answer.</p>}
      {!control && <p>This turn has ended. You can send your answer as a follow-up.</p>}
      {fields.map((q, i) => (
        <fieldset key={i} disabled={busy || !isAvailable()}>
          <legend>
            {q.header && <small>{q.header}</small>}
            {q.question}
          </legend>
          {q.options?.map((option, index) => (
            <label key={index} className="question-option">
              <input
                type="radio"
                name={group + i}
                checked={choices[i] === index}
                onChange={() => setChoices({ ...choices, [i]: index })}
              />
              <span>
                {option.label}
                {option.description && <small>{option.description}</small>}
              </span>
            </label>
          ))}
          {!!q.options?.length && q.isOther && (
            <label className="question-option">
              <input
                type="radio"
                name={group + i}
                checked={choices[i] === -1}
                onChange={() => setChoices({ ...choices, [i]: -1 })}
              />
              <span>Other answer</span>
            </label>
          )}
          {(!q.options?.length || choices[i] === -1) && (
            <label className="question-text">
              Your answer
              <input
                type={q.isSecret ? 'password' : 'text'}
                autoComplete="off"
                maxLength={8000}
                value={texts[i] ?? ''}
                onChange={(event) => setTexts({ ...texts, [i]: event.target.value })}
              />
            </label>
          )}
        </fieldset>
      ))}
      {error && (
        <p role="alert" className="warning">
          {error}
        </p>
      )}
      <button className="primary-button" type="submit" disabled={!ready || busy || !isAvailable()}>
        {!control ? 'Prepare follow-up' : busy ? 'Sending…' : 'Send answer'}
      </button>
    </form>
  );
}
