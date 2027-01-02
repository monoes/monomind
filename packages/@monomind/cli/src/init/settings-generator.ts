/**
 * Settings.json Generator
 * Creates .claude/settings.json with V1-optimized hook configurations
 */

import { MODEL_DEFAULTS } from '../pricing/model-pricing.js';
import { generateHooksConfig, generateStatusLineConfig } from './settings-generator-hooks.js';
import type { InitOptions } from './types.js';
import { detectPlatform } from './types.js';

/**
 * The allow rules monomind owns in .claude/settings.json. `init` writes them;
 * `init upgrade` adds any an existing file lacks (upgrade-steps.ts).
 *
 * SECURITY: tightened allowlist patterns.
 *   `Bash(npx monomind*)` previously matched any package starting with
 *   "monomind" (including a hypothetical future typosquat). Anchor to the
 *   official scope/namespaces only, with an explicit space between command
 *   tokens so partial-prefix matches are rejected.
 */
export const MONOMIND_ALLOW_RULES: readonly string[] = [
  'Bash(npx @monomind/*)',
  'Bash(npx monomind *)',
  'Bash(npx -y monomind *)',
  'Bash(npx monomind@*)',
  // Generated hooks and guidance pin the scoped package (#738, #754).
  'Bash(npx -y --package=@monoes/monomindcli@* monomind *)',
  'Bash(node .claude/helpers/*)',
  'mcp__monomind__*',
];

/**
 * The deny rules monomind owns in .claude/settings.json. `init` writes them;
 * `init` on an existing file and `init upgrade` add any it lacks.
 *
 * SECURITY: an agent must not rewrite its own permissions, plant git hooks
 * or redirect git's hook/ssh execution (all are code-execution footholds).
 */
export const MONOMIND_DENY_RULES: readonly string[] = [
  'Read(./.env)',
  'Read(./.env.*)',
  'Write(./.claude/settings*)',
  'Edit(./.claude/settings*)',
  // The node the hook commands fall back to (node-resolve.ts).
  'Write(~/.monomind/node-path)',
  'Edit(~/.monomind/node-path)',
  'Write(./.git/hooks/**)',
  'Edit(./.git/hooks/**)',
  'Bash(git config core.hooksPath*)',
  'Bash(git config --global core.hooksPath*)',
  'Bash(git config core.sshCommand*)',
  'Bash(git config --global core.sshCommand*)',
];

/**
 * Claude Code signs commits and pull requests as co-author unless told not to.
 * The author is the user; these values also work on versions without `false`.
 */
export const NO_AI_ATTRIBUTION = { commit: '', pr: '', sessionUrl: false } as const;

/**
 * Generate the complete settings.json content
 */
export function generateSettings(options: InitOptions): object {
  const settings: Record<string, unknown> = {};

  // Add hooks if enabled
  if (options.components.settings) {
    settings.hooks = generateHooksConfig(options.hooks, options.components.monograph);
  }

  // Add statusLine configuration if enabled
  if (options.statusline.enabled) {
    settings.statusLine = generateStatusLineConfig(options);
  }

  settings.attribution = { ...NO_AI_ATTRIBUTION };

  // Add permissions (MONOMIND_ALLOW_RULES and MONOMIND_DENY_RULES above)
  settings.permissions = {
    allow: [...MONOMIND_ALLOW_RULES],
    deny: [...MONOMIND_DENY_RULES],
  };

  // Note: Claude Code expects 'model' to be a string, not an object
  // Model preferences are stored in monomind settings instead
  // settings.model = 'claude-sonnet-4-5-20250929'; // Uncomment if you want to set a default model

  settings.env = {
    // Claude Code's experimental Agent Teams (long-lived teammate agents that
    // message the lead) are opt-in (`init --agent-teams`, #655): nothing in
    // Monomind uses them, and idle teammate messages keep waking a large parent
    // context.
    ...(options.agentTeams ? { CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1' } : {}),
    // Monomind specific environment
    MONOMIND_V1_ENABLED: 'true',
    MONOMIND_HOOKS_ENABLED: 'true',
    // Quiet by default: silence per-prompt advisory blocks ([AUDIT],
    // [CODEBASE], [MONOGRAPH], [INTELLIGENCE], [COST], …). Side-effects
    // (file writes, telemetry, route mutations) are unchanged, and the one
    // [PICK] line still reaches Claude. Opt out by removing this or setting
    // it to 0.
    MONOMIND_HOOK_QUIET: '1',
  };

  // Detect platform for platform-aware configuration
  const platform = detectPlatform();

  // Add V1-specific settings
  settings.monomind = {
    version: '3.0.0',
    enabled: true,
    platform: {
      os: platform.os,
      arch: platform.arch,
      shell: platform.shell,
    },
    modelPreferences: {
      default: MODEL_DEFAULTS.opus,
      routing: MODEL_DEFAULTS.haiku,
    },
    ...(options.agentTeams
      ? {
          agentTeams: {
            enabled: true,
            teammateMode: 'auto', // 'auto' | 'in-process' | 'tmux'
            taskListEnabled: true,
            mailboxEnabled: true,
            coordination: {
              autoAssignOnIdle: true, // Auto-assign pending tasks when teammate is idle
              trainPatternsOnComplete: true, // Train neural patterns when tasks complete
              notifyLeadOnComplete: true, // Notify team lead when tasks complete
              sharedMemoryNamespace: 'agent-teams', // Memory namespace for team coordination
            },
            hooks: {
              teammateIdle: {
                enabled: true,
                autoAssign: true,
                checkTaskList: true,
              },
              taskCompleted: {
                enabled: true,
                trainPatterns: true,
                notifyLead: true,
              },
            },
          },
        }
      : {}),
    monoswarm: {
      topology: options.runtime.topology,
      maxAgents: options.runtime.maxAgents,
    },
    memory: {
      backend: options.runtime.memoryBackend,
    },
    neural: {
      enabled: options.runtime.enableNeural,
    },
    learning: {
      enabled: true,
      autoTrain: true,
      patterns: ['coordination', 'optimization', 'prediction'],
      retention: {
        shortTerm: '24h',
        longTerm: '30d',
      },
    },
    adr: {
      autoGenerate: true,
      directory: '/docs/adr',
      template: 'madr',
    },
    ddd: {
      trackDomains: true,
      validateBoundedContexts: true,
      directory: '/docs/ddd',
    },
    security: {
      autoScan: true,
      scanOnEdit: true,
      cveCheck: true,
      threatModel: true,
    },
  };

  return settings;
}

/**
 * Generate settings.json as formatted string
 */
export function generateSettingsJson(options: InitOptions): string {
  const settings = generateSettings(options);
  return JSON.stringify(settings, null, 2);
}
