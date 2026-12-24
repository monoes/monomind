'use strict';
// How a hook's text reaches the model, by event (code.claude.com/docs/en/hooks):
// plain stdout on the PLAIN events (PreCompact: as compaction instructions),
// JSON hookSpecificOutput.additionalContext on the CONTEXT events, and not at
// all on the others, where the text goes to stderr (the debug log).

const PLAIN = ['SessionStart', 'UserPromptSubmit', 'UserPromptExpansion', 'PostModelSwitch', 'PreCompact'];
const CONTEXT = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'SubagentStart'];

function emit(event, lines) {
  if (!lines.length) return;
  const text = lines.join('\n');
  if (PLAIN.indexOf(event) !== -1) process.stdout.write(text + '\n');
  else if (CONTEXT.indexOf(event) !== -1) {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }) + '\n');
  } else process.stderr.write(text + '\n');
}

module.exports = { PLAIN: PLAIN, CONTEXT: CONTEXT, emit: emit };
