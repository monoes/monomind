// packages/@monomind/cli/src/orgrt/claude-alias-env.ts
/**
 * #857: Claude Code picks its own model for aliases and background work, and an
 * installed version can still point one at an older model (2.1.289 ran Haiku 4.5
 * in the background). These variables point each alias at the newest of its
 * family, on first-party Claude only.
 */
import { latestModel, outdatedModelHint } from '../latest-models.js';
import { isFirstPartyClaude } from './claude-endpoint.js';

/** Fable has no default: it is never assigned. A value someone else set for it is
 *  only moved to the newest Fable when it is superseded. */
const FAMILIES = ['opus', 'sonnet', 'haiku', 'fable'] as const;

const aliasKey = (family: string): string => `ANTHROPIC_DEFAULT_${family.toUpperCase()}_MODEL`;

export interface ClaudeAliasEnv {
  /** Merge over the spawned CLI's environment. */
  env: Record<string, string>;
  /** Superseded values a settings file sets: only inline `settings` outrank it. */
  settings: Record<string, string>;
  /** The model background work runs on (first-party only). */
  helperModel?: string;
}

/** `env` is what the CLI is spawned with, `settingsEnv` the `env` of the settings
 *  files it loads (which win). A current value either of them sets is kept. */
export function claudeAliasEnv(
  env: Record<string, string | undefined>,
  settingsEnv: Record<string, string>,
): ClaudeAliasEnv {
  const out: ClaudeAliasEnv = { env: {}, settings: {} };
  if (!isFirstPartyClaude({ ...env, ...settingsEnv })) return out;
  for (const family of FAMILIES) {
    const key = aliasKey(family);
    const own = settingsEnv[key] || env[key];
    let value = own;
    if (!own) {
      if (family === 'fable') continue;
      value = out.env[key] = latestModel('claude', family);
    } else {
      const newer = outdatedModelHint(own);
      if (newer) {
        value = out.env[key] = newer;
        if (settingsEnv[key]) out.settings[key] = newer;
      }
    }
    if (family === 'haiku') out.helperModel = value;
  }
  return out;
}
