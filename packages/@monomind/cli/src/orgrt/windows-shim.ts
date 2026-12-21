// packages/@monomind/cli/src/orgrt/windows-shim.ts
/**
 * Windows cannot spawn a `.cmd`/`.bat` without a shell (CVE-2024-27980: EINVAL),
 * and a shell would put model/user-controlled prompts through cmd.exe quoting.
 * So an npm `.cmd` shim is never run: the file it launches is read out of it and
 * spawned directly (a native exe as is, a node script through node). Anything
 * that cannot be resolved throws an actionable error instead of EINVAL.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, normalize } from 'node:path';

export interface ResolvedCommand {
  command: string;
  args: string[];
}

const SHIM = /\.(cmd|bat)$/i;
// npm's shim names its target as "%dp0%\<relative path>" (or %~dp0).
const TARGET = /"?%~?dp0%?[\\/]+([^"%\r\n]+?)"?(?=\s|$)/gi;

export function resolveWindowsShim(
  command: string,
  argv: string[],
  runner: string,
  node: string = process.execPath,
  exists: (p: string) => boolean = existsSync,
  read: (p: string) => string = (p) => readFileSync(p, 'utf8'),
): ResolvedCommand {
  if (!SHIM.test(command)) return { command, args: argv };
  const fail = (why: string): never => {
    throw new Error(
      `${runner}: cannot run the Windows shim ${command} (${why}). Monomind never runs .cmd/.bat ` +
        `through a shell. Install the runner's native build, or set its <X>_CLI_BIN override to the ` +
        `real .exe (for codex: node_modules\\@openai\\codex\\node_modules\\@openai\\codex-win32-x64\\vendor\\...\\codex.exe).`,
    );
  };
  let text: string;
  try {
    text = read(command);
  } catch {
    return fail('unreadable');
  }
  const dir = dirname(command);
  for (const m of text.matchAll(TARGET)) {
    const rel = m[1].trim().replace(/\\/g, '/');
    if (!rel || isAbsolute(rel) || rel.split('/').includes('..')) continue;
    const target = normalize(join(dir, rel));
    if (!exists(target)) continue;
    const ext = extname(target).toLowerCase();
    if (ext === '.exe' || ext === '.com') return { command: target, args: argv };
    if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
      return { command: node, args: [target, ...argv] };
    }
  }
  return fail('no native exe or node script found in it');
}
