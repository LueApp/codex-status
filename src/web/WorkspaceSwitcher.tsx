import { useEffect, useState } from 'react';
import { accountApi, type Account, type AccountMachine } from './remote-account.js';
import { savedConnections } from './transport.js';

export interface WorkspaceNavigation {
  local?: { address: string; name: string };
  onDirect: (address: string, writeHistory?: boolean) => Promise<void>;
  onAccount: (machine: string) => Promise<void>;
  onManage: () => void;
}

export function WorkspaceSwitcher({
  value,
  navigation,
  machines,
}: {
  value: string;
  navigation: WorkspaceNavigation;
  machines?: AccountMachine[];
}) {
  const [paired, setPaired] = useState<AccountMachine[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (machines) return;
    const abort = new AbortController();
    const refresh = async () => {
      try {
        const status = await accountApi<{ configured: boolean }>(
          '/remote/status',
          undefined,
          abort.signal,
        );
        if (!status.configured) return;
        const account = await accountApi<Account>('/remote/account', undefined, abort.signal);
        if (!abort.signal.aborted) setPaired(account.machines);
      } catch {
        /* Local-only dashboards may not have an account connection. */
      }
    };
    void refresh();
    window.addEventListener('focus', refresh);
    return () => {
      abort.abort();
      window.removeEventListener('focus', refresh);
    };
  }, [machines]);
  const connections = savedConnections();
  if (navigation.local && !connections.some((item) => item.address === navigation.local!.address))
    connections.unshift({ address: navigation.local.address, label: navigation.local.name });
  return (
    <div className="workspace-switcher">
      <label>
        <span className="workspace-switcher-label">Workspace</span>
        <select
          aria-label="Workspace"
          value={value}
          disabled={busy}
          onChange={async (event) => {
            const next = event.target.value;
            setBusy(true);
            setError('');
            try {
              if (next.startsWith('direct:')) await navigation.onDirect(next.slice(7));
              else await navigation.onAccount(next === 'all' ? 'all' : next.slice(7));
            } catch (cause) {
              if ((cause as Error).name !== 'AbortError') setError((cause as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          {!value && <option value="">Choose workspace</option>}
          {connections.length > 0 && (
            <optgroup label="Direct connections">
              {connections.map((item) => (
                <option key={item.address} value={'direct:' + item.address}>
                  {['127.0.0.1', 'localhost', '[::1]'].includes(new URL(item.address).hostname)
                    ? 'Local'
                    : 'Direct'}{' '}
                  · {item.label || item.address}
                </option>
              ))}
            </optgroup>
          )}
          <optgroup label="Account PCs">
            <option value="all">All PCs</option>
            {value.startsWith('remote:') &&
              !(machines ?? paired).some((machine) => value === 'remote:' + machine.id) && (
                <option value={value} disabled>
                  Selected PC · unavailable
                </option>
              )}
            {(machines ?? paired).map((machine) => (
              <option key={machine.id} value={'remote:' + machine.id}>
                {machine.name}
                {machine.online ? '' : ' · Offline'}
              </option>
            ))}
          </optgroup>
        </select>
      </label>
      <button className="machine-switch" onClick={navigation.onManage}>
        Manage connections
      </button>
      {busy && <span role="status">Switching…</span>}
      {error && (
        <div className="warning">
          <span role="alert">{error}</span>{' '}
          <button onClick={() => setError('')} aria-label="Dismiss connection error">
            ×
          </button>
        </div>
      )}
    </div>
  );
}
