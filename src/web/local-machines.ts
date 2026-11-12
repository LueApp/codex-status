import type { AccountMachineIdentity } from '../shared/remote.js';
import type { Account } from './remote-account.js';
import { directClient, savedConnections, target, type AuthState } from './transport.js';
import { localMachineClient, type ApiClient } from './api-client.js';

export interface LocalMachine {
  address: string;
  auth: AuthState;
  identity: AccountMachineIdentity;
  client: ApiClient;
}
export function loopbackAddress(address: string) {
  try {
    const url = new URL(address);
    return (
      ['http:', 'https:'].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    );
  } catch {
    return false;
  }
}
export function matchesAccountMachine(
  identity: AccountMachineIdentity | undefined,
  ownerId: string,
  relay: string,
  deviceId: string,
) {
  return (
    !!identity &&
    /^[a-f0-9]{32}$/.test(identity.id) &&
    identity.id === deviceId &&
    identity.ownerId === ownerId &&
    identity.relayUrl === relay
  );
}
export function localMachineAddresses(preferred?: string) {
  return [
    ...new Set(
      [preferred, target(), ...savedConnections().map((item) => item.address)].filter(
        (address): address is string => !!address && loopbackAddress(address),
      ),
    ),
  ].slice(0, 10);
}
export async function discoverLocalMachines(
  account: Account,
  addresses: string[],
  signal?: AbortSignal,
): Promise<Map<string, LocalMachine>> {
  const matches = new Map<string, LocalMachine>();
  if (!account.user || !addresses.length) return matches;
  const results = await Promise.all(
    [...new Set(addresses)]
      .filter(loopbackAddress)
      .slice(0, 10)
      .map(async (address) => {
        try {
          const client = directClient(address);
          const auth = await client.api<AuthState>('/api/auth', {
            signal: AbortSignal.any([AbortSignal.timeout(2000), ...(signal ? [signal] : [])]),
          });
          if (!auth.authenticated || auth.remote || !auth.accountMachine) return null;
          const machine = account.machines.find((machine) =>
            matchesAccountMachine(
              auth.accountMachine,
              account.user!.id,
              location.origin,
              machine.id,
            ),
          );
          if (!machine) return null;
          return {
            address: new URL(address).origin,
            auth: { ...auth, machine: machine.name },
            identity: auth.accountMachine,
            client: localMachineClient(client, machine.id),
          };
        } catch {
          return null;
        }
      }),
  );
  signal?.throwIfAborted();
  for (const match of results)
    if (match && !matches.has(match.identity.id)) matches.set(match.identity.id, match);
  return matches;
}
