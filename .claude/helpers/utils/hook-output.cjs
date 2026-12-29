'use strict';
// How a hook's text reaches the model, by event (code.claude.com/docs/en/hooks):
// plain stdout on the PLAIN events (PreCompact: as compaction instructions),
// JSON hookSpecificOutput.additionalContext on the CONTEXT events, and not at
// all on the others, where the text goes to stderr (the debug log).

const PLAIN = ['SessionStart', 'UserPromptSubmit', 'UserPromptExpansion', 'PostModelSwitch', 'PreCompact'];
const CONTEXT = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'SubagentStart'];

function emit(event, lines, extra) {
  const hasLines = Array.isArray(lines) && lines.length > 0;
  const hasExtra = !!(extra && typeof extra === 'object' && Object.keys(extra).length > 0);
  if (!hasLines && !hasExtra) return;
  const text = hasLines ? lines.join('\n') : '';
  if (PLAIN.indexOf(event) !== -1) {
    if (hasLines) process.stdout.write(text + '\n');
  } else if (CONTEXT.indexOf(event) !== -1) {
    const out = Object.assign({ hookEventName: event }, extra || {});
    if (hasLines) out.additionalContext = text;
    process.stdout.write(JSON.stringify({ hookSpecificOutput: out }) + '\n');
  } else if (hasLines) {
    process.stderr.write(text + '\n');
  }
}

module.exports = { PLAIN: PLAIN, CONTEXT: CONTEXT, emit: emit };
