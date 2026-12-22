/**
 * Statusline script section: the host's stdin JSON. Mirrors
 * .claude/helpers/utils/statusline-stdin.cjs (the generated script is standalone).
 * Spliced verbatim into generateStatuslineScript() output.
 */

export const STATUSLINE_STDIN_SECTION = `// Claude Code pipes session JSON to the statusline on stdin. Its model, cost and
// context figures beat anything guessed from files.
const NO_HOST = { model: null, costUsd: null, contextPct: null };

function parseHostInput(raw) {
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return NO_HOST;
  }
  const model = data?.model?.display_name || data?.model?.id;
  const cost = data?.cost?.total_cost_usd;
  const pct = data?.context_window?.used_percentage;
  return {
    // Printed to a terminal: drop control characters.
    model: typeof model === 'string' ? model.replace(/[\\x00-\\x1f\\x7f-\\x9f]/g, '') : null,
    costUsd: Number.isFinite(cost) ? cost : null,
    contextPct: Number.isFinite(pct) ? Math.round(pct) : null,
  };
}

// Calls done() once with the host's figures. A terminal, or a pipe that is never
// closed, must not hang the render.
function readHostInput(done) {
  if (process.stdin.isTTY) return done(NO_HOST);
  let raw = '';
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    process.stdin.destroy();
    done(parseHostInput(raw));
  };
  const timer = setTimeout(finish, 500);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    raw += chunk;
    if (raw.length > 1e6) finish();
  });
  process.stdin.on('end', finish);
  process.stdin.on('error', finish);
}

// Model, session cost and context % as the host reports them.
let host = NO_HOST;

`;
