// packages/@monomind/cli/src/orgrt/claude-deny-settings.ts
/**
 * A role's deny rules reach Claude Code as one `--disallowedTools=` argument.
 * With one rule per protected path that argument passes 32,767 characters, the
 * limit of a Windows command line, and the role dies with `spawn ENAMETOOLONG`
 * before its first turn. On Windows a long list therefore keeps only the bare
 * tool names on the command line and carries the path rules in a settings
 * file (`permissions.deny`, the same "flag settings" tier). No rule is dropped.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudePathRule } from './role-sandbox-restrictions.js';

/** Leaves room for the other arguments under the 32,767 limit. */
export const WINDOWS_DENY_ARG_LIMIT = 16_000;

export interface DenyTransport {
  disallowedTools?: string[];
  /** Path of the settings file, or the inline object when no file is needed. */
  settings?: string | { env: Record<string, string> };
  dispose: () => void;
}

export function denyTransport(
  rules: string[] | undefined,
  inlineEnv: Record<string, string>,
  platform: NodeJS.Platform = process.platform,
): DenyTransport {
  const inline = Object.keys(inlineEnv).length ? { settings: { env: inlineEnv } } : {};
  const list = rules ?? [];
  if (platform !== 'win32' || list.join(',').length <= WINDOWS_DENY_ARG_LIMIT)
    return { ...(list.length ? { disallowedTools: list } : {}), ...inline, dispose: () => {} };
  const dir = mkdtempSync(join(tmpdir(), 'monomind-deny-'));
  const file = join(dir, 'settings.json');
  const scoped = list.filter((r) => r.includes('('));
  // The role must not edit its own limits.
  const own = claudePathRule('Edit', `${dir}/**`);
  try {
    writeFileSync(
      file,
      JSON.stringify({ ...(inline.settings ?? {}), permissions: { deny: [...scoped, own] } }),
      { mode: 0o600 },
    );
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  return {
    disallowedTools: list.filter((r) => !r.includes('(')),
    settings: file,
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}
