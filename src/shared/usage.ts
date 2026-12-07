export interface UsageWindow {
  id: string;
  remainingPercent: number | null;
  windowDurationMins: number | null;
  resetsAt: number | null;
}
export interface UsageAccount {
  id: string;
  alias: string;
  source?: 'machine' | 'managed';
  buckets: {
    id: string;
    name: string;
    planType: string | null;
    windows: UsageWindow[];
  }[];
  resetCredits: {
    availableCount: number;
    credits:
      | {
          id: string;
          resetType: string;
          status: string;
          expiryKnown: boolean;
          expiresAt: number | null;
        }[]
      | null;
  } | null;
  lastSuccessAt: number | null;
  stale: boolean;
  message: string | null;
  refreshing: boolean;
  canReset: boolean;
  resetActivity?: { kind: string; at: number } | null;
  resetAutomationError?: string | null;
}
export interface UsageSettings {
  pollIntervalSeconds: number;
  staleAfterSeconds: number;
  lowAllowancePercent: number;
  timeoutSeconds: number;
  manualCooldownSeconds: number;
  retryBaseSeconds: number;
  retryMaxSeconds: number;
  autoUseResetCredits: boolean;
}
export interface UsageSnapshot {
  accounts: UsageAccount[];
  paused: boolean;
  serverTime: number;
  manualAvailableAt: number;
  settings: UsageSettings;
  desktopWidget?: boolean;
  login?: UsageLogin;
  watch: {
    port: number | null;
    accounts: UsageAccount[];
    warning: string | null;
    lowAllowancePercent: number;
  };
}
export interface UsageLogin {
  status: string;
  accountId?: string;
  verificationUrl?: string;
  userCode?: string;
  message?: string;
}
