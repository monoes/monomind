'use strict';
// Extracted from hook-handler.cjs — handles 'compact-manual' and 'compact-auto' events.
// PreCompact stdout becomes the instructions for the compaction summary, so
// only what the summary must keep is printed.

const INSTRUCTIONS = [
  'In the summary, keep:',
  "- the user's instructions, constraints and prohibitions, verbatim",
  '- open tasks, their status and the next step',
  '- the path of every file edited, and what is still uncommitted or unverified',
].join('\n');

module.exports = {
  handle: async function() {
    console.log(INSTRUCTIONS);
  },
};
