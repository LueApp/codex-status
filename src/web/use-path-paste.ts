import { useEffect, useRef, useState, type KeyboardEvent, type ClipboardEvent } from 'react';
import { useApiClient } from './ApiContext.js';

export function usePathPaste(
  enabled: boolean,
  disabled: boolean,
  onChange: (value: string) => void,
) {
  const { api, connectionScope, isLocalConnection } = useApiClient();
  const [reading, setReading] = useState(false);
  const [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);
  const intent = useRef<{
    input: HTMLTextAreaElement;
    scope: string;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const canPaste = enabled && isLocalConnection();
  const clearIntent = () => {
    if (intent.current) clearTimeout(intent.current.timer);
    intent.current = null;
  };
  useEffect(
    () => () => {
      clearIntent();
      active.current?.abort();
    },
    [],
  );
  async function read(input: HTMLTextAreaElement, scope: string) {
    if (active.current || disabled || scope !== connectionScope()) return;
    const before = input.value,
      start = input.selectionStart,
      end = input.selectionEnd;
    const controller = new AbortController();
    active.current = controller;
    setReading(true);
    setError('');
    try {
      const result = await api<{ paths: string[] }>('/api/clipboard-paths', {
        method: 'POST',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
      });
      if (controller.signal.aborted || !input.isConnected || scope !== connectionScope()) return;
      if (input.value !== before)
        throw new Error(
          'Your draft changed while reading paths. Press Ctrl+Shift+V again to insert them.',
        );
      if (
        !Array.isArray(result.paths) ||
        !result.paths.length ||
        result.paths.some(
          (path) => typeof path !== 'string' || !path.startsWith('/') || /[\0\r\n]/.test(path),
        )
      )
        throw new Error('No usable copied-file paths were returned.');
      const text = result.paths.join('\n');
      const next = before.slice(0, start) + text + before.slice(end);
      if (next.length > input.maxLength && input.maxLength >= 0)
        throw new Error('The copied paths exceed the prompt length limit. Copy fewer files.');
      onChange(next);
      requestAnimationFrame(() => {
        if (!input.isConnected || scope !== connectionScope()) return;
        if (document.activeElement !== input) return;
        input.setSelectionRange(start + text.length, start + text.length);
      });
    } catch (cause) {
      if (!controller.signal.aborted && input.isConnected && scope === connectionScope())
        setError((cause as Error).message);
    } finally {
      if (active.current === controller) {
        active.current = null;
        setReading(false);
      }
    }
  }
  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    clearIntent();
    if (
      !canPaste ||
      disabled ||
      event.nativeEvent.isComposing ||
      event.repeat ||
      event.altKey ||
      !(event.ctrlKey || event.metaKey) ||
      !event.shiftKey ||
      event.key.toLowerCase() !== 'v'
    )
      return;
    const input = event.currentTarget,
      scope = connectionScope();
    // Let ordinary text use the browser's native paste. Some browsers suppress
    // the paste event for copied files, so use a bounded fallback in that case.
    intent.current = {
      input,
      scope,
      timer: setTimeout(() => {
        clearIntent();
        void read(input, scope);
      }, 250),
    };
  }
  function onPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const pending = intent.current;
    clearIntent();
    if (!pending || !canPaste || disabled) return;
    event.stopPropagation();
    if (event.clipboardData.getData('text/plain') && !event.clipboardData.types.includes('Files'))
      return;
    event.preventDefault();
    void read(event.currentTarget, pending.scope);
  }
  return { canPaste, reading, error, onKeyDown, onPaste };
}
