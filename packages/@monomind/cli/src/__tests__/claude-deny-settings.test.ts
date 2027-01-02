import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { NO_AI_ATTRIBUTION } from '../init/settings-generator.js';
import { denyTransport, WINDOWS_DENY_ARG_LIMIT } from '../orgrt/claude-deny-settings.js';
import { claudePathRule } from '../orgrt/role-sandbox-restrictions.js';

const long = Array.from({ length: 400 }, (_, i) =>
  claudePathRule('Edit', `C:\\Users\\someone\\protected\\dir-${i}/**`),
);

describe('denyTransport', () => {
  it('keeps a short list, and every non-Windows list, on the command line', () => {
    expect(denyTransport(['A', 'Edit(/x)'], {}, 'win32')).toMatchObject({
      disallowedTools: ['A', 'Edit(/x)'],
    });
    const linux = denyTransport(long, { K: 'v' }, 'linux');
    expect(linux.disallowedTools).toEqual(long);
    expect(linux.settings).toEqual({ env: { K: 'v' }, attribution: NO_AI_ATTRIBUTION });
  });
  it('a long Windows list moves the path rules to a settings file and drops none', () => {
    const t = denyTransport(['AskUserQuestion', ...long], { K: 'v' }, 'win32');
    expect(t.disallowedTools).toEqual(['AskUserQuestion']);
    expect((t.disallowedTools ?? []).join(',').length).toBeLessThan(WINDOWS_DENY_ARG_LIMIT);
    const file = t.settings as string;
    const s = JSON.parse(readFileSync(file, 'utf8'));
    expect(s.env).toEqual({ K: 'v' });
    for (const r of long) expect(s.permissions.deny).toContain(r);
    expect(s.permissions.deny).toHaveLength(long.length + 1);
    t.dispose();
    expect(existsSync(file)).toBe(false);
  });
  it('no rules: only the attribution setting is sent', () => {
    const t = denyTransport(undefined, {}, 'win32');
    expect(t.disallowedTools).toBeUndefined();
    expect(t.settings).toEqual({ attribution: NO_AI_ATTRIBUTION });
  });
});

describe('claudePathRule', () => {
  it('spells a Windows path the way Claude Code matches it', () => {
    expect(claudePathRule('Edit', 'C:\\Users\\me\\x/**')).toBe('Edit(//c/Users/me/x/**)');
    expect(claudePathRule('Read', 'D:/a/b')).toBe('Read(//d/a/b)');
  });
  it('leaves a POSIX path as it was', () => {
    expect(claudePathRule('Edit', '/srv/a\\b/**')).toBe('Edit(//srv/a\\b/**)');
  });
});
