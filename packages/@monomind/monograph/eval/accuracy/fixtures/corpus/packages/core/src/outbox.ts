import { Mailbox } from './mailbox.js';

export function deliver(box: Mailbox): void {
  box.push('hello');
}

export function collectLines(): string[] {
  const lines: string[] = [];
  lines.push('not a mailbox');
  return lines;
}

export function openMailbox(): Mailbox {
  return new Mailbox();
}
