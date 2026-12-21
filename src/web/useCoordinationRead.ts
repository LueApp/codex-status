import { useEffect, useRef, useState } from 'react';
import { useApiClient } from './ApiContext.js';

// A slow poll must not overwrite a newer enrollment or group-management receipt.
export function useCoordinationRead<T>(path: string) {
  const { api } = useApiClient();
  const [result, setResult] = useState<{ path: string; data: T }>();
  const [error, setError] = useState('');
  const generation = useRef(0);
  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      const before = generation.current;
      try {
        const next = await api<T>(path, { signal: abort.signal });
        if (!abort.signal.aborted && before === generation.current) {
          setResult({ path, data: next });
          setError('');
        }
      } catch (cause) {
        if (!abort.signal.aborted && before === generation.current)
          setError((cause as Error).message);
      } finally {
        if (!abort.signal.aborted) timer = setTimeout(load, 4500);
      }
    }
    void load();
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [api, path]);
  function replace(next: T) {
    generation.current++;
    setResult({ path, data: next });
    setError('');
  }
  return { data: result?.path === path ? result.data : undefined, error, replace };
}
