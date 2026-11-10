import { request, type AuthState } from './transport.js';

export function recoverAuthentication(
  onAuth: (auth: AuthState) => void,
  onUnavailable: () => void,
  onMissing: () => void,
  clientRequest: typeof request = request,
) {
  let stopped = false,
    active: AbortController | null = null,
    startedAt = 0,
    wakeAfterFlight = false,
    timer: ReturnType<typeof setTimeout> | undefined;
  const check = async () => {
    if (stopped || active) return;
    const controller = new AbortController();
    active = controller;
    startedAt = Date.now();
    try {
      const response = await clientRequest('/api/auth', {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
      });
      if (stopped || controller.signal.aborted) return;
      // A static website has no authentication endpoint of its own.
      if (response.status === 404) {
        stopped = true;
        onMissing();
        return;
      }
      // A rejected session needs the connection form.
      // Network failures and temporary server errors should keep retrying.
      const next: AuthState = [401, 403].includes(response.status)
        ? { authenticated: false, mode: 'local' }
        : await response.json();
      if (
        (!response.ok && ![401, 403].includes(response.status)) ||
        typeof next.authenticated !== 'boolean'
      )
        throw new Error('Authentication check unavailable');
      if (!stopped && !controller.signal.aborted) {
        stopped = true;
        onAuth(next);
      }
    } catch {
      if (!stopped && !controller.signal.aborted) onUnavailable();
    } finally {
      active = null;
      if (!stopped) {
        if (wakeAfterFlight) {
          wakeAfterFlight = false;
          void check();
        } else timer = setTimeout(check, 2000);
      }
    }
  };
  const wake = () => {
    if (stopped) return;
    clearTimeout(timer);
    if (active) {
      wakeAfterFlight = true;
      // Browser timeouts can pause during sleep. Replace a stale request on wake.
      if (Date.now() - startedAt >= 10000) active.abort();
    } else void check();
  };
  const visible = () => {
    if (!document.hidden) wake();
  };
  window.addEventListener('online', wake);
  window.addEventListener('focus', visible);
  window.addEventListener('pageshow', visible);
  document.addEventListener('visibilitychange', visible);
  void check();
  return () => {
    stopped = true;
    clearTimeout(timer);
    active?.abort();
    window.removeEventListener('online', wake);
    window.removeEventListener('focus', visible);
    window.removeEventListener('pageshow', visible);
    document.removeEventListener('visibilitychange', visible);
  };
}
