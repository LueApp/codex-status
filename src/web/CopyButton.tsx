import { useEffect, useState } from 'react';

function copyWithSelection(text: string, container: HTMLElement) {
  const focused = document.activeElement;
  const selection = window.getSelection();
  const ranges = selection
    ? Array.from({ length: selection.rangeCount }, (_, index) =>
        selection.getRangeAt(index).cloneRange(),
      )
    : [];
  const input = document.createElement('textarea');
  input.value = text;
  input.readOnly = true;
  input.tabIndex = -1;
  input.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;font-size:16px';
  // A modal makes elements outside it inert, so keep the fallback inside the dialog.
  container.append(input);
  try {
    input.focus({ preventScroll: true });
    input.select();
    if (!document.execCommand('copy')) throw new Error('Copy unavailable');
  } finally {
    input.remove();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
    if (selection) {
      selection.removeAllRanges();
      for (const range of ranges) selection.addRange(range);
    }
  }
}

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [result, setResult] = useState<{
    text: string;
    status: 'copying' | 'copied' | 'error';
  }>();
  const status = result?.text === text ? result.status : undefined;

  useEffect(() => {
    if (result?.status !== 'copied') return;
    const timer = setTimeout(() => setResult(undefined), 2000);
    return () => clearTimeout(timer);
  }, [result]);

  return (
    <span className="copy-control">
      <button
        type="button"
        className="copy-button"
        aria-label={label === 'Copy' ? 'Copy reply' : label}
        title="Copy original reply text, including Markdown"
        disabled={!text}
        aria-disabled={!text || status === 'copying'}
        onClick={async (event) => {
          if (status === 'copying') return;
          const container = event.currentTarget.closest('dialog') ?? document.body;
          setResult({ text, status: 'copying' });
          try {
            try {
              await navigator.clipboard.writeText(text);
            } catch {
              copyWithSelection(text, container);
            }
            setResult({ text, status: 'copied' });
          } catch {
            setResult({ text, status: 'error' });
          }
        }}
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          aria-hidden="true"
        >
          <rect x="8" y="8" width="12" height="13" rx="2" />
          <path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" />
        </svg>
        <span aria-live="polite">
          {status === 'copied' ? 'Copied!' : status === 'copying' ? 'Copying…' : label}
        </span>
      </button>
      {status === 'error' && (
        <span className="copy-error" role="alert">
          Couldn’t copy. Select the reply text and copy it manually.
        </span>
      )}
    </span>
  );
}
