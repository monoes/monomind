export * from './ledger.js';
export { formatMoney } from './money.js';

/** Open a new account for an owner. */
export function openAccount(owner: string): string {
  return `account:${owner}`;
}
