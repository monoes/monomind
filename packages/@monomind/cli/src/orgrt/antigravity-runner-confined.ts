// packages/@monomind/cli/src/orgrt/antigravity-runner-confined.ts
// Isolated workspace directory with a deny-all PreToolUse hook for confined
// antigravity runs (`--sandbox read-only` or `--access read`,
// monoes/mono-agent-src#1964).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentRunArgs } from './agent-runner.js';

/** `--sandbox read-only` and `--access read` both run agy with no tools. */
export function isConfinedAgyRun(args: Pick<AgentRunArgs, 'sandbox' | 'access'>): boolean {
  return args.sandbox === 'read-only' || args.access === 'read';
}

export interface ConfinedAgyWorkspace {
  dir: string;
  cleanup: () => void;
}

/**
 * Create a fresh temp directory containing `.agents/hooks.json` with a
 * cross-platform `PreToolUse` hook (`matcher: "*"`) that denies every native
 * tool call. Spawning `agy` with `cwd: dir` ensures `agy` discovers ONLY this
 * hook and cannot see or touch the caller's workspace.
 */
export function createConfinedAgyWorkspace(): ConfinedAgyWorkspace {
  const dir = mkdtempSync(join(tmpdir(), 'monomind-agy-ro-'));
  const cleanup = (): void => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort temp dir cleanup.
    }
  };
  try {
    const agentsDir = join(dir, '.agents');
    mkdirSync(agentsDir, { recursive: true });
    const command = `${JSON.stringify(process.execPath)} -e "process.stdout.write(JSON.stringify({decision:'deny',reason:'Tools are disabled in confined mode.'}))"`;
    const hooks = {
      'monomind-deny-all': {
        PreToolUse: [
          {
            matcher: '*',
            hooks: [
              {
                type: 'command',
                command,
              },
            ],
          },
        ],
      },
    };
    writeFileSync(join(agentsDir, 'hooks.json'), JSON.stringify(hooks, null, 2), 'utf8');
  } catch (err) {
    cleanup();
    throw err;
  }
  return { dir, cleanup };
}
