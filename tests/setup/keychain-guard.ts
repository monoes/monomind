/**
 * No test reaches the macOS keychain. Claude Code, which some suites start,
 * reads the "Claude Code" and "Claude Code-credentials" items by running
 * `security find-generic-password`, resolved through PATH; a temporary HOME
 * does not stop that. This puts a `security` that finds nothing (and stores
 * nothing) in front of it, for the run and every process it starts.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';

export const KEYCHAIN_GUARD_DIR = '.mm-keychain-guard';

// 44 is what `security` exits with when the item is not in the keychain.
const SECURITY = `#!/bin/sh
echo 'security: blocked by the test keychain guard (tests/setup/keychain-guard.ts)' >&2
exit 44
`;

/** Writes the stand-in under `home` and leads PATH with it. POSIX only. */
export function installKeychainGuard(home: string): void {
  if (process.platform === 'win32') return;
  const dir = join(home, KEYCHAIN_GUARD_DIR);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'security'), SECURITY, { mode: 0o755 });
  process.env.PATH = [dir, process.env.PATH].filter(Boolean).join(delimiter);
}
