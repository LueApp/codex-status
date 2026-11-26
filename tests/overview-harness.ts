import { loadAccountRoster, readMachine, type AccountOverview } from '../src/web/remote-account.js';

export async function loadAccountOverview(
  previous?: AccountOverview,
  signal?: AbortSignal,
  addresses?: string[],
): Promise<AccountOverview> {
  const roster = await loadAccountRoster(signal, addresses);
  const machines = await Promise.all(
    roster.machines.map((machine) =>
      readMachine(
        machine,
        previous?.user.id === roster.user.id
          ? previous.machines.find((m) => m.id === machine.id)
          : undefined,
        roster.locals.get(machine.id),
        signal,
      ),
    ),
  );
  return { user: roster.user, machines };
}
