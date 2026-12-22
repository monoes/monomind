'use strict';
// monolean: 207-line protocol replaced with compact routing table.
// The enforcement prose, anti-drift guards, iron laws, and mandatory patterns
// are redundant with using-superpowers skill and add ~4K tokens per session.
// The routing table is the unique value — tells Claude which skill for which task.
// Full protocol loads on-demand via /mastermind.

// Opt-in: only emit the routing table when MONOMIND_MASTERMIND=1.
// Off by default to cut ~1.5K tokens of per-session injection; load on-demand via /mastermind.
if (String(process.env.MONOMIND_MASTERMIND || '') === '1') {
process.stdout.write(
  '## Mastermind Skill Router\n\n' +
  'Invoke the matching skill BEFORE responding. If unsure, check — invoking and finding it irrelevant costs less than skipping it.\n\n' +
  '| Task | Skill |\n|---|---|\n' +
  '| Debug/fix bug, TDD | `mastermind:debug` |\n' +
  '| Verify claim/test/fix, code/content review | `mastermind:review` |\n' +
  '| Apply received review | `mastermind:receive-review` |\n' +
  '| Write implementation plan | `mastermind:plan` |\n' +
  '| Execute a plan | `mastermind:execute` |\n' +
  '| Ingest spec → agent tasks | `mastermind:createtask` |\n' +
  '| Execute task file/board | `mastermind:do` |\n' +
  '| Design before code, architecture/DDD | `mastermind:design` |\n' +
  '| Build feature/fix | `mastermind:plan` then `mastermind:execute` |\n' +
  '| Research/analysis | `mastermind:research` |\n' +
  '| Ideation | `mastermind:idea` / `mastermind:ideate` |\n' +
  '| Improvement analysis | `mastermind:improve` |\n' +
  '| Marketing/sales/content | `mastermind:marketing` / `mastermind:sales` / `mastermind:content` |\n' +
  '| Release/finish branch | `mastermind:release` |\n' +
  '| Isolated work | `mastermind:worktree` |\n' +
  '| Brain/memory inspect | `mastermind:brain` |\n\n' +
  'Process skills (debug, design, idea, research) set the approach. Execution skills (execute, review, release) carry it out.\n' +
  'Subagents with `<SUBAGENT-STOP>` gate skip this routing.\n'
);
}
