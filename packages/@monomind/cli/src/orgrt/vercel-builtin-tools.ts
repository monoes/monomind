// packages/@monomind/cli/src/orgrt/vercel-builtin-tools.ts
/**
 * Built-in file and shell tools for vercel-runtime roles that opt in with
 * `builtin_tools: true` — the vercel runtime has no CLI of its own, so
 * without them a role can coordinate (org tools, tool_providers) but cannot
 * read, change or run anything.
 *
 * The tools take Claude Code's names and input shapes (Read, Write, Edit,
 * Bash with file_path / content / old_string / new_string / command), so the
 * policy engine checks them exactly as it checks a Claude role's: fileRead /
 * fileWrite scope on real paths, the roots, the credential and authority deny
 * lists, the .git and org authority files, the git level and denyExec. The
 * runner calls canUseTool before every handler here (vercel-runner.ts).
 *
 * Bash runs inside the role's authority mask (bwrap or Seatbelt, as for any
 * subprocess runtime), in its own process group, without the provider API
 * keys of the daemon's environment. It is not offered on Windows.
 */
import { spawn } from 'node:child_process';
import { existsSync, promises as fsp } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import type { OrgToolDef } from './agent-runner-types.js';
import { maskedCommand } from './authority-mask.js';
import { DEFAULT_CLAUDE_BASH_TIMEOUT_MS, MAX_CLAUDE_BASH_TIMEOUT_MS } from './bash-timeout.js';
import { ANTHROPIC_MANAGED_ENV_KEYS, omitAnthropicManagedKeys } from './provider.js';

/** The roles that run in-process with no file or shell tool of their own: the
 *  vercel runtime without `builtin_tools`. Every check that exempts such a role
 *  from the OS mask, the sign review or the push credentials asks this. */
export function isToollessInProcess(
  runtime: string | undefined,
  role: { builtin_tools?: boolean },
): boolean {
  return runtime === 'vercel' && role.builtin_tools !== true;
}

const READ_DEFAULT_LINES = 2000;
const READ_LINE_CHARS = 2000;
/** Read's whole output, so one call cannot fill the context. */
const READ_OUTPUT_CHARS = 100_000;
/** Read and Edit load the file into the daemon's memory: larger is refused. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
/** Output of one Bash call kept for the model: the head and the tail. */
const BASH_OUTPUT_CHARS = 30_000;
const KILL_GRACE_MS = 2000;

export interface BuiltinToolsOptions {
  cwd: string;
  /** The session env (git guard, TMPDIR, org attribution). */
  env: Record<string, string>;
  /** Variables the shell must not see (provider API keys), besides the
   *  ANTHROPIC_* credentials, which it never sees. */
  hideEnv: readonly string[];
  authorityMask?: string[];
  signal?: AbortSignal;
  /** Default and maximum Bash timeout (run_config.bash_timeout_ms). */
  bashTimeoutMs?: number;
  platform?: NodeJS.Platform;
}

const path = (cwd: string, p: unknown): string => resolve(cwd, String(p));

export function buildBuiltinTools(o: BuiltinToolsOptions): OrgToolDef[] {
  const tools: OrgToolDef[] = [
    {
      name: 'Read',
      description:
        'Read a text file. file_path is absolute or relative to the working directory. Returns numbered lines; ' +
        `use offset (1-based line) and limit (default ${READ_DEFAULT_LINES}) for long files.`,
      schema: {
        file_path: z.string(),
        offset: z.number().int().positive().optional(),
        limit: z.number().int().positive().optional(),
      },
      strict: {},
      concurrent: true,
      handler: async (a) => {
        const p = path(o.cwd, a.file_path);
        await refuseLarge(p);
        const lines = (await fsp.readFile(p, 'utf8')).split('\n');
        const from = Math.max(1, Number(a.offset ?? 1));
        const count = Number(a.limit ?? READ_DEFAULT_LINES);
        const shown: string[] = [];
        let size = 0;
        for (const [i, l] of lines.slice(from - 1, from - 1 + count).entries()) {
          const line =
            l.length > READ_LINE_CHARS ? `${l.slice(0, READ_LINE_CHARS)}… [line truncated]` : l;
          size += line.length + 8;
          if (size > READ_OUTPUT_CHARS && shown.length) break;
          shown.push(`${String(from + i).padStart(6)}\t${line}`);
        }
        const rest = lines.length - (from - 1 + shown.length);
        return {
          text:
            shown.join('\n') +
            (rest > 0 ? `\n[${rest} more lines; read on with offset ${from + shown.length}]` : ''),
        };
      },
    },
    {
      name: 'Write',
      description:
        'Create or overwrite a file with the given content. Parent directories are created. Prefer Edit for changes to an existing file.',
      schema: { file_path: z.string(), content: z.string() },
      strict: {},
      handler: async (a) => {
        const p = path(o.cwd, a.file_path);
        await fsp.mkdir(dirname(p), { recursive: true });
        await fsp.writeFile(p, String(a.content));
        return { text: `wrote ${String(a.content).length} characters to ${p}` };
      },
    },
    {
      name: 'Edit',
      description:
        'Replace old_string with new_string in a file. old_string must match exactly once unless replace_all is true. Read the file first.',
      schema: {
        file_path: z.string(),
        old_string: z.string(),
        new_string: z.string(),
        replace_all: z.boolean().optional(),
      },
      strict: {},
      handler: async (a) => {
        const p = path(o.cwd, a.file_path);
        await refuseLarge(p);
        const text = await fsp.readFile(p, 'utf8');
        const from = String(a.old_string);
        if (!from) throw new Error('old_string is empty');
        if (from === String(a.new_string))
          throw new Error('old_string and new_string are the same');
        const count = text.split(from).length - 1;
        if (count === 0) throw new Error(`old_string was not found in ${p}`);
        if (count > 1 && a.replace_all !== true)
          throw new Error(
            `old_string occurs ${count} times in ${p}; give more context to make it unique, or set replace_all`,
          );
        await fsp.writeFile(p, text.split(from).join(String(a.new_string)));
        return { text: `replaced ${a.replace_all === true ? count : 1} occurrence(s) in ${p}` };
      },
    },
  ];
  if ((o.platform ?? process.platform) !== 'win32') tools.push(bashTool(o));
  return tools;
}

function bashTool(o: BuiltinToolsOptions): OrgToolDef {
  const max = Math.min(
    o.bashTimeoutMs ?? DEFAULT_CLAUDE_BASH_TIMEOUT_MS,
    MAX_CLAUDE_BASH_TIMEOUT_MS,
  );
  const shell = existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
  return {
    name: 'Bash',
    description:
      'Run a shell command in the working directory and return its combined output and exit code. ' +
      `timeout is in milliseconds (default and maximum ${max}).`,
    schema: {
      command: z.string(),
      timeout: z.number().int().positive().optional(),
      description: z.string().optional(),
    },
    strict: {},
    handler: (a) => {
      const timeout = Math.min(Number(a.timeout ?? max), max);
      const env = { ...omitAnthropicManagedKeys(process.env), ...o.env };
      for (const k of [...ANTHROPIC_MANAGED_ENV_KEYS, ...o.hideEnv]) delete env[k];
      const [cmd, argv] = maskedCommand(o.authorityMask, shell, ['-c', String(a.command)]);
      return runCommand(cmd, argv, { cwd: o.cwd, env, timeout, signal: o.signal });
    },
  };
}

function runCommand(
  cmd: string,
  argv: string[],
  o: { cwd: string; env: Record<string, string>; timeout: number; signal?: AbortSignal },
): Promise<{ text: string }> {
  return new Promise((done, fail) => {
    if (o.signal?.aborted) return fail(new Error('the session was stopped'));
    const child = spawn(cmd, argv, {
      cwd: o.cwd,
      env: o.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Its own process group, so a timeout or a stop ends the whole tree.
      detached: true,
    });
    let out = '';
    let dropped = 0;
    const take = (chunk: Buffer) => {
      const s = chunk.toString('utf8');
      const room = BASH_OUTPUT_CHARS * 4 - out.length;
      if (room > 0) out += s.slice(0, room);
      dropped += Math.max(0, s.length - Math.max(0, room));
    };
    child.stdout?.on('data', take);
    child.stderr?.on('data', take);
    let why: string | undefined;
    const kill = (reason: string) => {
      why ??= reason;
      const signalTree = (sig: NodeJS.Signals) => {
        try {
          if (child.pid) process.kill(-child.pid, sig);
        } catch {
          /* already gone */
        }
      };
      signalTree('SIGTERM');
      setTimeout(() => signalTree('SIGKILL'), KILL_GRACE_MS).unref();
    };
    const timer = setTimeout(() => kill(`timed out after ${o.timeout} ms`), o.timeout);
    const onAbort = () => kill('the session was stopped');
    o.signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (err) => {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      fail(err);
    });
    child.on('close', (code, sig) => {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', onAbort);
      const body =
        clipMiddle(out, BASH_OUTPUT_CHARS) +
        (dropped ? `\n[${dropped} more characters not kept]` : '');
      const status = why ?? (code === null ? `killed by ${sig}` : `exit code ${code}`);
      done({ text: `${body}${body.endsWith('\n') || !body ? '' : '\n'}[${status}]` });
    });
  });
}

async function refuseLarge(p: string): Promise<void> {
  const { size } = await fsp.stat(p);
  if (size > MAX_FILE_BYTES)
    throw new Error(
      `${p} is ${(size / 1024 / 1024).toFixed(1)} MB, over the ${MAX_FILE_BYTES / 1024 / 1024} MB this tool loads; use Bash (head, sed -n, grep) to work on part of it`,
    );
}

export function clipMiddle(s: string, max: number): string {
  if (s.length <= max) return s;
  const half = Math.floor(max / 2);
  return `${s.slice(0, half)}\n[… ${s.length - max} characters omitted …]\n${s.slice(-half)}`;
}
