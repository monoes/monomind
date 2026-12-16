'use strict';
const { readMode } = require('./monolean-config.cjs');

// Off unless MONOMIND_SUBAGENT_CONTEXT=1, until an eval shows it helps.
const mode = process.env.MONOMIND_SUBAGENT_CONTEXT === '1' && readMode();
if (!mode || mode === 'off') process.exit(0);

// monolean: full manifesto replaced with compact directive. Subagents get a
// focused task — they don't need 100 lines of philosophy to write lean code.
require('./utils/hook-output.cjs').emit('SubagentStart', [
  'MONOLEAN MODE ACTIVE — level: ' + mode + '. ' +
  'Write the minimum code that works. Stdlib over deps. Delete over add. ' +
  'No unrequested abstractions, no scaffolding, no boilerplate.',
]);
