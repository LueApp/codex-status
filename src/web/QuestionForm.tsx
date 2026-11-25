import { useId, useState } from 'react';
import type { QuestionAnswer, QuestionControl } from '../shared/questions.js';
import { useApiClient } from './ApiContext.js';

export function QuestionForm({ control }: { control: QuestionControl }) {
  const { api, isAvailable } = useApiClient();
  const group = useId();
  const [choices, setChoices] = useState<Record<number, number>>({});
  const [texts, setTexts] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState('');
  const answers: QuestionAnswer['answers'] = control.questions.map((q, i) =>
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
      <h3>{control.blocking ? 'Codex is waiting for your answer' : 'Question from Codex'}</h3>
      {!control.blocking && <p>Codex can keep working while you answer.</p>}
      {control.questions.map((q, i) => (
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
        {busy ? 'Sending…' : 'Send answer'}
      </button>
    </form>
  );
}
