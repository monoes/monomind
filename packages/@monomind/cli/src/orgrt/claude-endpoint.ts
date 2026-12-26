// packages/@monomind/cli/src/orgrt/claude-endpoint.ts
/**
 * Where a Claude Code turn will send its requests: Anthropic itself, or a custom
 * endpoint, Bedrock, Vertex or Foundry. Model names are only ours to choose on
 * the first (#857): the others serve their own ids.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

type Env = Record<string, string | undefined>;

/** Claude Code's own switches to a provider other than Anthropic's API. */
const PROVIDER_FLAGS = [
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_GATEWAY',
];

const isOn = (v: string | undefined): boolean => !!v && !/^(0|false|no|off)$/i.test(v);

function isAnthropicUrl(url: string): boolean {
  try {
    return new URL(url).hostname === 'api.anthropic.com';
  } catch {
    return false;
  }
}

/** True when `env` (what the turn runs with, settings `env` merged over it)
 *  leaves Claude Code on Anthropic's own API. */
export function isFirstPartyClaude(env: Env): boolean {
  if (PROVIDER_FLAGS.some((k) => isOn(env[k]))) return false;
  if (env.ANTHROPIC_UNIX_SOCKET) return false;
  return !env.ANTHROPIC_BASE_URL || isAnthropicUrl(env.ANTHROPIC_BASE_URL);
}

function managedSettingsDir(): string {
  if (process.platform === 'darwin') return '/Library/Application Support/ClaudeCode';
  if (process.platform === 'win32') return 'C:\\Program Files\\ClaudeCode';
  return '/etc/claude-code';
}

/** Claude Code's config directory for a turn running with `env`. */
export function claudeConfigDir(env: Env): string {
  return env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude');
}

function envBlock(file: string): Record<string, string> {
  try {
    const env = (JSON.parse(readFileSync(file, 'utf8')) as { env?: unknown }).env;
    if (!env || typeof env !== 'object') return {};
    return Object.fromEntries(
      Object.entries(env).filter((e): e is [string, string] => typeof e[1] === 'string'),
    );
  } catch {
    return {}; // missing or broken: Claude Code applies nothing from it either
  }
}

function dropIns(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => join(dir, f));
  } catch {
    return [];
  }
}

/** The settings files a turn loads, lowest precedence first. */
function settingsFiles(
  sources: readonly string[],
  cwd: string,
  env: Env,
  managedDir: string,
): string[] {
  return [
    ...(sources.includes('user') ? [join(claudeConfigDir(env), 'settings.json')] : []),
    ...(sources.includes('project') ? [join(cwd, '.claude', 'settings.json')] : []),
    ...(sources.includes('local') ? [join(cwd, '.claude', 'settings.local.json')] : []),
    join(managedDir, 'managed-settings.json'),
    ...dropIns(join(managedDir, 'managed-settings.d')),
  ];
}

/** The `model` of the settings files a turn loads; undefined when none set it. */
export function claudeSettingsModel(
  sources: readonly string[],
  cwd: string,
  env: Env,
  managedDir: string = managedSettingsDir(),
): string | undefined {
  let model: string | undefined;
  for (const file of settingsFiles(sources, cwd, env, managedDir)) {
    try {
      const m = (JSON.parse(readFileSync(file, 'utf8')) as { model?: unknown }).model;
      if (typeof m === 'string' && m) model = m;
    } catch {
      /* missing or broken: sets nothing */
    }
  }
  return model;
}

/** The `env` blocks of the settings files a turn loads, merged in Claude Code's
 *  order (user, project, local, then managed, which it always loads). Claude
 *  Code applies them over the process environment. */
export function claudeSettingsEnv(
  sources: readonly string[],
  cwd: string,
  env: Env,
  managedDir: string = managedSettingsDir(),
): Record<string, string> {
  return Object.assign({}, ...settingsFiles(sources, cwd, env, managedDir).map(envBlock));
}
