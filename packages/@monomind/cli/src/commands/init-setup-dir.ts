/** `monomind init --setup-dir` (#868): run it and report the launch arguments. */
import { initSetupDir } from '../init/setup-dir.js';
import { output } from '../output.js';
import type { CommandContext, CommandResult } from '../types.js';

export async function runInitSetupDir(
  ctx: CommandContext,
  project: string,
  setupDir: string,
  json: boolean,
): Promise<CommandResult> {
  const target = ctx.flags.target ?? ctx.flags.platforms ?? ctx.flags.platform;
  const unsupported = target !== undefined && target !== 'claude';
  // init prints as it goes; with --json stdout carries one document only.
  const realWrite = process.stdout.write.bind(process.stdout);
  if (json) process.stdout.write = process.stderr.write.bind(process.stderr) as typeof realWrite;
  let result: Awaited<ReturnType<typeof initSetupDir>> | undefined;
  try {
    if (!unsupported) {
      result = await initSetupDir({ project, setupDir, force: ctx.flags.force === true });
    }
  } finally {
    process.stdout.write = realWrite;
  }
  const error = result
    ? result.errors.join('; ')
    : '--setup-dir supports Claude Code only (no other --target).';
  if (error) {
    if (json) process.stdout.write(`${JSON.stringify({ success: false, error })}\n`);
    else output.printError(error);
    return { success: false, exitCode: 1 };
  }
  if (json) {
    const { errors: _, ...payload } = result as NonNullable<typeof result>;
    process.stdout.write(`${JSON.stringify({ success: true, ...payload })}\n`);
  } else {
    const { launchArgs } = result as NonNullable<typeof result>;
    output.printSuccess(`Setup files written to ${setupDir}; ${project} was not changed.`);
    output.writeln(`Start Claude Code in the project with:`);
    output.writeln(`  claude ${launchArgs.map((a) => JSON.stringify(a)).join(' ')}`);
  }
  return { success: true };
}
