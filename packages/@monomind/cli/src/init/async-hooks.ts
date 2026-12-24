/**
 * The hooks written with `async: true`: those that neither gate nor hand output
 * to the model. One list for `init` (settings-generator-hooks.ts) and for the
 * Claude plugin's hooks.json (scripts/build-claude-plugin.mjs, which reads the
 * quoted entries from this file's text).
 *
 * An entry is `<event>:<id>`, where the id is the hook's subcommand, or the
 * helper's file name when it takes none. SessionEnd stays synchronous: Claude
 * Code cancels async hooks still running at teardown.
 */
export const ASYNC_HOOKS: readonly string[] = [
  'PostToolUse:post-graph-tool',
  'UserPromptSubmit:monolean-tracker.cjs',
  'SessionStart:control-start.cjs',
  'PreCompact:session-end',
  'SubagentStart:subagent-start',
  'SubagentStop:post-task',
  'SubagentStop:subagent-stop',
];

/** Set `async: true` on the listed hooks of a `hooks` block, in place. */
export function markAsyncHooks(hooks: Record<string, unknown[]>): void {
  for (const [event, groups] of Object.entries(hooks)) {
    for (const group of groups as { hooks: { command: string; async?: boolean }[] }[]) {
      for (const hook of group.hooks) {
        const [, file, sub] = hook.command.match(/([\w-]+\.cjs)"?'?\s*([\w-]*)/) ?? [];
        if (ASYNC_HOOKS.includes(`${event}:${sub || file}`)) hook.async = true;
      }
    }
  }
}
