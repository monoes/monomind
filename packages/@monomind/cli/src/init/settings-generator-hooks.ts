/**
 * Settings.json Generator — hook command builders and hooks config
 * Split out of settings-generator.ts (file-size sweep). Pure move.
 */

import { markAsyncHooks } from './async-hooks.js';
import { NO_NODE_BLOCKS, NO_NODE_QUIET, RESOLVE_NODE_ASSIGN } from './node-resolve.js';
import type { HooksConfig, InitOptions } from './types.js';

/**
 * POSIX shell snippet assigning the real project directory to $p.
 *
 * $CLAUDE_PROJECT_DIR can come up empty (observed in a live session after an
 * EnterWorktree/ExitWorktree cycle) or stale/wrong — blindly trusting it (or
 * blindly falling back to a bare `.`) breaks every hook with a cryptic Node
 * MODULE_NOT_FOUND before the script even starts, on every tool call. This
 * validates the env var against the actual helpers directory, falls back to
 * $PWD (same validation), and — since a hook can fire with cwd inside a
 * subdirectory of the project — walks up parent directories (the same way
 * git looks for `.git`) until `.claude/helpers` is found or the filesystem
 * root is hit. `dirname` shortens the path monotonically, so this always
 * terminates in at most a few iterations; it never loops.
 */
export const RESOLVE_PROJECT_DIR_ASSIGN =
  'p="$CLAUDE_PROJECT_DIR"; [ -d "$p/.claude/helpers" ] || p="$PWD"; ' +
  'while [ ! -d "$p/.claude/helpers" ] && [ "$p" != "/" ]; do p=$(dirname "$p"); done;';

/**
 * Build a hook command with reliable project-directory and node resolution.
 *
 * Uses portable `node` (resolved from PATH at runtime) instead of baking
 * the absolute `process.execPath` from the machine that ran `monomind init`.
 * The old approach broke when settings.json was copied across platforms
 * (e.g. Windows → macOS via git) because the absolute path and `cmd /c`
 * wrapper were specific to the generating OS.
 *
 * A host started without the shell profile may have no `node` on PATH; the
 * command then takes the one recorded outside the project (node-resolve.ts).
 * `noNode` says what happens when there is none at all.
 */
export function hookCmd(script: string, subcommand = '', noNode = NO_NODE_QUIET): string {
  const args = subcommand ? ` ${subcommand}` : '';
  // The command gate may ask a question only when it knows its host is Claude Code.
  const host = subcommand === 'pre-bash' ? 'MONOMIND_HOOK_HOST=claude ' : '';
  return `sh -c '${RESOLVE_PROJECT_DIR_ASSIGN} ${RESOLVE_NODE_ASSIGN} ${noNode} ${host}exec "$n" "$p/${script}"${args}'`;
}

/** The hook-handler subcommands that are safety gates: they fail closed. */
const GATES = new Set(['pre-bash', 'pre-write']);

/** Shorthand for CJS hook-handler commands */
export function hookHandlerCmd(subcommand: string): string {
  return hookCmd(
    '.claude/helpers/hook-handler.cjs',
    subcommand,
    GATES.has(subcommand) ? NO_NODE_BLOCKS : NO_NODE_QUIET,
  );
}

/** The `Stop` kg-distill command: exits at once, without starting `node`, unless
 *  MONOMIND_KG_NUDGE explicitly opts in (1|true|on|yes) and the session is
 *  interactive. The handler repeats these checks and adds the rest (headless, CI). */
export const KG_DISTILL_GUARD =
  'case "$MONOMIND_KG_NUDGE" in 1|[tT][rR][uU][eE]|[oO][nN]|[yY][eE][sS]) ;; *) exit 0;; esac; ' +
  '[ -z "$MONOMIND_ORG_ROLE$MONOMIND_ORG_NAME$MONOMIND_SDK_AGENT$MONOMIND_AGENT_EXEC" ] || exit 0;';

function kgDistillCmd(): string {
  return hookHandlerCmd('kg-distill').replace("sh -c '", `sh -c '${KG_DISTILL_GUARD} `);
}

/** Shorthand for capture-handler (agent telemetry for org dashboard) */
function captureHandlerCmd(subcommand: string): string {
  return hookCmd('.claude/helpers/handlers/capture-handler.cjs', subcommand);
}

/** Shorthand for standalone CJS helper scripts (no subcommand) */
function standaloneHelperCmd(script: string): string {
  return hookCmd(`.claude/helpers/${script}`);
}

/**
 * Generate statusLine configuration for Claude Code
 * Uses local helper script for cross-platform compatibility (no npx cold-start)
 */
export function generateStatusLineConfig(_options: InitOptions): object {
  // Claude Code pipes JSON session data to the script via stdin.
  // Valid fields: type, command, padding (optional).
  // The script runs after each assistant message (debounced 300ms).
  return {
    type: 'command',
    command: standaloneHelperCmd('statusline.cjs'),
  };
}

/**
 * Generate hooks configuration
 * Uses local hook-handler.cjs for cross-platform compatibility.
 * All hooks invoke scripts directly via `node <script> <subcommand>`,
 * working identically on Windows, macOS, and Linux.
 */
/** Claude Code reads hook `timeout` in seconds; HooksConfig.timeout is milliseconds. */
function seconds(ms: number): number {
  return Math.max(1, Math.ceil(ms / 1000));
}

export function generateHooksConfig(config: HooksConfig, monograph = true): object {
  const hooks: Record<string, unknown[]> = {};

  // Node.js scripts handle errors internally via try/catch.
  // No shell-level error suppression needed (2>/dev/null || true breaks Windows).

  // PreToolUse — validate commands and edits before execution
  if (config.preToolUse) {
    hooks.PreToolUse = [
      {
        matcher: 'Bash',
        hooks: [
          {
            type: 'command',
            command: hookHandlerCmd('pre-bash'),
            timeout: seconds(config.timeout),
          },
        ],
      },
      {
        // NotebookEdit is listed explicitly: its content field (`new_source`)
        // is scanned by the same secrets gate as Write/Edit/MultiEdit, so it
        // must not depend on `Edit` happening to substring-match.
        matcher: 'Write|Edit|MultiEdit|NotebookEdit',
        hooks: [
          {
            // Was 'pre-edit' — not a registered hook-handler.cjs dispatch
            // command (only 'pre-write' is), so this silently no-op'd on
            // every default init: hook-handler.cjs's dispatcher falls through
            // to `else if (command) { console.log('[OK] Hook: ' + command); }`
            // for any unrecognized subcommand, meaning the secrets-detection
            // gate (gates-handler.cjs's handlePreWrite) never actually ran
            // for any project set up via a default `monomind init`.
            type: 'command',
            command: hookHandlerCmd('pre-write'),
            timeout: seconds(config.timeout),
          },
        ],
      },
      // Task/Agent spawns → record whether the subagent followed the prompt's
      // [PICK] (.monomind/pick-adherence.jsonl). Observation only, never blocks.
      {
        matcher: 'Task|Agent',
        hooks: [
          {
            type: 'command',
            command: hookHandlerCmd('pre-agent'),
            timeout: 3,
          },
        ],
      },
      // Grep/Glob → monograph_query intercept (saves tokens vs full scan)
      {
        matcher: 'Grep|Glob',
        hooks: [
          {
            type: 'command',
            command: hookHandlerCmd('pre-search'),
            timeout: 4,
          },
        ],
      },
    ];
  }

  // PostToolUse — record edits for session metrics / learning
  if (config.postToolUse) {
    hooks.PostToolUse = [
      {
        matcher: 'Write|Edit|MultiEdit',
        hooks: [
          {
            type: 'command',
            command: hookHandlerCmd('post-edit'),
            timeout: 10,
          },
        ],
      },
      // monograph_* tool calls → telemetry counter
      {
        matcher: 'mcp__monomind__monograph_.*',
        hooks: [
          {
            type: 'command',
            command: hookHandlerCmd('post-graph-tool'),
            timeout: 2,
          },
        ],
      },
    ];
  }

  // UserPromptSubmit — intelligent task routing + lean mode switching
  if (config.userPromptSubmit) {
    hooks.UserPromptSubmit = [
      {
        hooks: [
          {
            type: 'command',
            command: hookHandlerCmd('route'),
            // Covers the route hook's own exit deadline with the longest Jev
            // window (MONOMIND_JEV_HOOK_TIMEOUT_MS, capped at 3 s, + 1.5 s).
            timeout: 12,
          },
          {
            type: 'command',
            command: standaloneHelperCmd('monolean-tracker.cjs'),
            timeout: 3,
          },
          {
            type: 'command',
            command: standaloneHelperCmd('mesh-inbox.cjs'),
            timeout: 3,
          },
        ],
      },
    ];
  }

  // SessionStart — restore session state + build knowledge graph
  if (config.sessionStart) {
    const sessionStartHooks: object[] = [
      {
        type: 'command',
        command: hookHandlerCmd('session-restore'),
        timeout: 15,
      },
      {
        type: 'command',
        command: standaloneHelperCmd('mesh-title.cjs'),
        timeout: 3,
      },
    ];

    if (monograph) {
      sessionStartHooks.push({
        type: 'command',
        command: standaloneHelperCmd('monograph-freshen.cjs'),
        timeout: 5,
      });
    }

    sessionStartHooks.push({
      type: 'command',
      command: standaloneHelperCmd('control-start.cjs'),
      timeout: 5,
    });

    sessionStartHooks.push({
      type: 'command',
      command: standaloneHelperCmd('monolean-activate.cjs'),
      timeout: 5,
    });

    hooks.SessionStart = [{ hooks: sessionStartHooks }];
  }

  // SessionEnd — persist session state
  if (config.sessionStart) {
    hooks.SessionEnd = [
      {
        hooks: [
          {
            type: 'command',
            command: hookHandlerCmd('session-end'),
            timeout: 10,
          },
        ],
      },
    ];
  }

  // PreCompact — preserve context before compaction
  if (config.preCompact) {
    hooks.PreCompact = [
      {
        matcher: 'manual',
        hooks: [
          {
            type: 'command',
            command: hookHandlerCmd('compact-manual'),
          },
          {
            type: 'command',
            command: hookHandlerCmd('session-end'),
            timeout: 5,
          },
        ],
      },
      {
        matcher: 'auto',
        hooks: [
          {
            type: 'command',
            command: hookHandlerCmd('compact-auto'),
          },
          {
            type: 'command',
            command: hookHandlerCmd('session-end'),
            timeout: 6,
          },
        ],
      },
    ];
  }

  // SubagentStart — capture-handler telemetry for org dashboard + lean mode propagation
  hooks.SubagentStart = [
    {
      hooks: [
        {
          type: 'command',
          command: captureHandlerCmd('subagent-start'),
          timeout: 5,
        },
        {
          type: 'command',
          command: standaloneHelperCmd('monolean-propagate.cjs'),
          timeout: 3,
        },
      ],
    },
  ];

  // SubagentStop — track agent completion for metrics + capture-handler telemetry
  // NOTE: The valid event is "SubagentStop" (not "SubagentEnd")
  hooks.SubagentStop = [
    {
      hooks: [
        {
          type: 'command',
          command: hookHandlerCmd('post-task'),
          timeout: 5,
        },
        {
          type: 'command',
          command: captureHandlerCmd('subagent-stop'),
          timeout: 10,
        },
      ],
    },
  ];

  // Stop — the session distil request (#903; handlers/kg-distill-handler.cjs).
  // Off by default; opt in with MONOMIND_KG_NUDGE=1 (or true/on/yes).
  if (config.stop) {
    const command = kgDistillCmd();
    hooks.Stop = [{ hooks: [{ type: 'command', command, timeout: 5 }] }];
  }

  // NOTE: Notification gets no hook: its only hook (hook-handler `notify`) did
  // nothing (#417).
  // NOTE: Monomind does not register TeammateIdle, TaskCompleted, or PostCompact
  // hooks; user hooks under those events are preserved on upgrade.

  // `async: true` (Claude Code only). Claude Code does not enforce `timeout` on
  // these; the scripts have their own deadlines.
  markAsyncHooks(hooks);
  return hooks;
}
