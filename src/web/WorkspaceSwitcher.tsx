import { useEffect, useState } from 'react';
import { accountApi, type Account, type AccountMachine } from './remote-account.js';
import { savedConnections } from './transport.js';
import type { AccountMachineIdentity } from '../shared/remote.js';
import { loopbackAddress, matchesAccountMachine } from './local-machines.js';

export interface WorkspaceNavigation {
  local?: { address: string; name: string; identity?: AccountMachineIdentity };
  onLocalName?: (name: string | undefined) => void;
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
  const [owner, setOwner] = useState('');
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
        if (!status.configured) {
          setPaired([]);
          setOwner('');
          return;
        }
        const account = await accountApi<Account>('/remote/account', undefined, abort.signal);
        if (!abort.signal.aborted) {
          setPaired(account.machines);
          setOwner(account.user?.id ?? '');
        }
      } catch {
        /* Local-only dashboards may not have an account connection. */
      }
    };
    void refresh();
    const timer = setInterval(() => {
      if (!document.hidden) void refresh();
    }, 15000);
    window.addEventListener('focus', refresh);
    return () => {
      abort.abort();
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
    };
  }, [machines, navigation.local?.identity?.id]);
  const choices = (machines ?? paired).map((machine): AccountMachine =>
    !machines &&
    navigation.local &&
    loopbackAddress(navigation.local.address) &&
    matchesAccountMachine(navigation.local.identity, owner, location.origin, machine.id)
      ? { ...machine, connection: 'local', localAddress: navigation.local.address }
      : machine,
  );
  const namedLocal = choices.find(
    (machine) =>
      machine.connection === 'local' && machine.localAddress === navigation.local?.address,
  )?.name;
  useEffect(() => {
    navigation.onLocalName?.(namedLocal);
  }, [namedLocal, navigation.onLocalName]);
  const connections = savedConnections();
  if (navigation.local && !connections.some((item) => item.address === navigation.local!.address))
    connections.unshift({ address: navigation.local.address, label: navigation.local.name });
  const localForAddress = (address: string) =>
    choices.find((machine) => machine.connection === 'local' && machine.localAddress === address);
  const selectedLocal = value.startsWith('direct:') ? localForAddress(value.slice(7)) : undefined;
  const selection = selectedLocal ? 'remote:' + selectedLocal.id : value;
  const unmatched = connections.filter((connection) => !localForAddress(connection.address));
  return (
    <div className="workspace-switcher">
      <label>
        <span className="workspace-switcher-label">Workspace</span>
        <select
          aria-label="Workspace"
          value={selection}
          disabled={busy}
          onChange={async (event) => {
            const next = event.target.value;
            setBusy(true);
            setError('');
            try {
              if (next.startsWith('direct:')) await navigation.onDirect(next.slice(7));
              else {
                const local = choices.find(
                  (machine) => machine.id === next.slice(7) && machine.connection === 'local',
                );
                if (local?.localAddress) await navigation.onDirect(local.localAddress);
                else await navigation.onAccount(next === 'all' ? 'all' : next.slice(7));
              }
            } catch (cause) {
              if ((cause as Error).name !== 'AbortError') setError((cause as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          {!value && <option value="">Choose workspace</option>}
          {unmatched.length > 0 && (
            <optgroup label="Direct connections">
              {unmatched.map((item) => (
                <option key={item.address} value={'direct:' + item.address}>
                  {['127.0.0.1', 'localhost', '[::1]'].includes(new URL(item.address).hostname)
                    ? 'Local connection'
                    : 'Direct'}{' '}
                  · {item.label || item.address}
                </option>
              ))}
            </optgroup>
          )}
          <optgroup label="Account PCs">
            <option value="all">All PCs</option>
            {selection.startsWith('remote:') &&
              !choices.some((machine) => selection === 'remote:' + machine.id) && (
                <option value={selection} disabled>
                  Selected PC · unavailable
                </option>
              )}
            {choices.map((machine) => (
              <option key={machine.id} value={'remote:' + machine.id}>
                {machine.name}
                {machine.connection === 'local'
                  ? ' · Local'
                  : machine.online
                    ? ' · Remote'
                    : machine.statusUnknown
                      ? ' · Status unavailable'
                      : ' · Offline'}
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
