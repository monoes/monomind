/**
 * What `.claude/settings.json` really holds after a run, for init's report:
 * a file with hooks of its own is merged into without `--force` only for env
 * and permissions, so monomind's hooks may be missing from it.
 */

import * as path from 'node:path';
import { type HooksByEvent, mergeMonomindHooks, monomindHookId } from './hook-settings.js';
import { generateSettings } from './settings-generator.js';
import type { InitOptions } from './types.js';
import { readSettingsObject } from './write-settings.js';

const EVENTS = [
  ['preToolUse', 'PreToolUse'],
  ['postToolUse', 'PostToolUse'],
  ['userPromptSubmit', 'UserPromptSubmit'],
  ['sessionStart', 'SessionStart'],
  ['preCompact', 'PreCompact'],
] as const;

export interface HookStatus {
  /** Requested hook types that have a monomind hook in the file. */
  enabled: number;
  /** Monomind hooks the options ask for that the file does not register. */
  missing: number;
  /** False when there is no readable settings.json. */
  readable: boolean;
}

export function settingsHookStatus(options: InitOptions): HookStatus {
  let hooks: HooksByEvent;
  try {
    const file = path.join(options.targetDir, '.claude', 'settings.json');
    hooks = (readSettingsObject(file).hooks ?? {}) as HooksByEvent;
    const reference = (generateSettings(options) as { hooks?: HooksByEvent }).hooks ?? {};
    const enabled = EVENTS.filter(
      ([option, event]) =>
        options.hooks[option] &&
        Array.isArray(hooks[event]) &&
        hooks[event].some((g) => g?.hooks?.some((h) => !!monomindHookId(h?.command))),
    ).length;
    return { enabled, missing: mergeMonomindHooks(hooks, reference).added.length, readable: true };
  } catch {
    return { enabled: 0, missing: 0, readable: false };
  }
}

export const missingHooksWarning = (missing: number): string =>
  `.claude/settings.json: ${missing} monomind hooks were not added, because the file already ` +
  'defines hooks. Add them with `monomind init upgrade --settings` (yours are kept).';
