export const sessionLifetimeSeconds = 30 * 24 * 60 * 60;
export const sessionRenewWindowSeconds = sessionLifetimeSeconds - 24 * 60 * 60;
export const sessionRenewalHeader = 'X-Codex-Status-Session';
