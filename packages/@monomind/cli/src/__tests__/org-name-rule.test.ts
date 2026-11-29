/**
 * One org-name rule for the CLI and the broker registry: 1-64 chars. The CLI
 * regex had no length cap, so a 65-char name passed `org run`'s validation and
 * only failed at broker registration, after the boss was already spawned.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateOrgName } from '../commands/org-control.js';

describe('validateOrgName', () => {
  let logged: string[];
  beforeEach(() => {
    logged = [];
    vi.spyOn(console, 'log').mockImplementation((t: string) => {
      logged.push(String(t));
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('accepts 1- and 64-char names', () => {
    expect(validateOrgName('a').ok).toBe(true);
    expect(validateOrgName('a'.repeat(64)).ok).toBe(true);
  });

  it('rejects a 65-char name with a message naming the rule', () => {
    const v = validateOrgName('a'.repeat(65));
    expect(v.ok).toBe(false);
    expect(logged.join('\n')).toMatch(/1-64/);
  });
});
