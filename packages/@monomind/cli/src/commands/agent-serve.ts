// packages/@monomind/cli/src/commands/agent-serve.ts
/** `monomind agent serve` — the command layer of orgrt/agent-serve.ts. */

import { readFileSync } from 'node:fs';
import { runAgentServe } from '../orgrt/agent-serve.js';
import { WarmPool } from '../orgrt/agent-serve-warm.js';
import { loadClaudeSdk } from '../orgrt/claude-sdk.js';
import { applyClaudePathFlag, claudePathOption } from '../orgrt/claude-selection.js';
import { preloadVercelSdk, VercelClientPool } from '../orgrt/vercel-client-pool.js';
import { output } from '../output.js';
import type { Command, CommandContext, CommandResult } from '../types.js';

const DEFAULTS = { 'max-concurrent': 8, 'max-warm': 4, 'idle-timeout': 600 } as const;

function packageVersion(): string {
  const url = new URL('../../../package.json', import.meta.url);
  return (JSON.parse(readFileSync(url, 'utf8')) as { version: string }).version;
}

export const serveCommand: Command = {
  name: 'serve',
  description: 'Serve many agent exec turns from one process over stdin/stdout (NDJSON)',
  options: [
    claudePathOption,
    { name: 'protocol', description: 'Protocol version pin (1)', type: 'string' },
    { name: 'max-concurrent', description: 'Turns running at once (default 8)', type: 'number' },
    {
      name: 'max-warm',
      description: 'Idle claude CLI processes kept for later turns (default 4, 0 = none)',
      type: 'number',
    },
    {
      name: 'idle-timeout',
      description: 'Seconds an idle claude CLI is kept (default 600)',
      type: 'number',
    },
  ],
  examples: [
    { command: 'monomind agent serve', description: 'Read turn frames on stdin until it closes' },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const usage = (message: string): CommandResult => {
      process.stderr.write(`${output.error(`agent serve: ${message}`)}\n`);
      return { success: false, exitCode: 2 };
    };
    const protocol = ctx.flags.protocol;
    if (protocol !== undefined && String(protocol) !== '1')
      return usage(`--protocol ${protocol} unsupported (this build implements v1)`);
    const numbers = {} as Record<keyof typeof DEFAULTS, number>;
    for (const name of Object.keys(DEFAULTS) as (keyof typeof DEFAULTS)[]) {
      // The parser may hand a hyphenated flag over in camelCase.
      const raw = ctx.flags[name] ?? ctx.flags[name.replace(/-(\w)/, (_, c) => c.toUpperCase())];
      const n = raw === undefined ? DEFAULTS[name] : Number(raw);
      if (!Number.isInteger(n) || n < (name === 'max-warm' ? 0 : 1))
        return usage(`--${name} must be a whole number (got "${raw}")`);
      numbers[name] = n;
    }
    applyClaudePathFlag(ctx.flags);

    const pool = new WarmPool({
      max: numbers['max-warm'],
      idleMs: numbers['idle-timeout'] * 1000,
    });
    const stop = new AbortController();
    process.once('SIGINT', () => stop.abort());
    process.once('SIGTERM', () => stop.abort());
    // Each running turn adds its own signal listeners.
    process.setMaxListeners(numbers['max-concurrent'] * 2 + 10);
    // A dead stdout ends the process at once; take kept CLIs with it.
    process.on('exit', () => pool.killAll());
    void loadClaudeSdk().catch(() => {}); // so the first claude turn does not wait
    void preloadVercelSdk().catch(() => {}); // so the first vercel turn does not wait
    const vercelClients = new VercelClientPool({ idleMs: numbers['idle-timeout'] * 1000 });

    const code = await runAgentServe({
      input: process.stdin,
      write: (frame) => {
        process.stdout.write(`${JSON.stringify(frame)}\n`);
      },
      version: packageVersion(),
      pool,
      vercelClients,
      maxConcurrent: numbers['max-concurrent'],
      signal: stop.signal,
    });
    await new Promise<void>((r) => process.stdout.write('', () => r()));
    process.exit(code);
  },
};
