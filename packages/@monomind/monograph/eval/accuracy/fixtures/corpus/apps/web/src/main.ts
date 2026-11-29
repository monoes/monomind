import { formatMoney, openAccount, postEntry } from '@gate/core';
import { greet } from '@gate/lib';
import { debounce } from '@web/util.js';

export function boot(): string {
  postEntry(openAccount('ada'));
  debounce(10);
  return greet(formatMoney(1));
}
