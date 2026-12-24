export const OFFLINE_ENV: 'MONOMIND_OFFLINE';
export const OFFLINE_NOTICE: string;

export interface OfflineCheckOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  home?: string;
}

export function isOffline(opts?: OfflineCheckOptions): boolean;
export function isLocalhostUrl(url: string): boolean;
export function offlineErrorMessage(action: string): string;
