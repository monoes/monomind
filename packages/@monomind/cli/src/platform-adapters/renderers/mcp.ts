/** Platform-aware rendering of the Monomind stdio MCP server. */

import { VERSION } from '../../index.js';
import type { ArtifactIntent, InstallScope, PlatformAdapter } from '../types.js';

export interface McpRenderOptions {
  scope: InstallScope;
  os?: NodeJS.Platform;
  env?: Readonly<Record<string, string>>;
  /** Exact version to pin the MCP server to (default: the running CLI); `latest` floats. */
  pin?: string;
}

export interface McpRenderResult {
  intents: ArtifactIntent[];
  diagnostics: string[];
}

/** Canonical scoped package; the unscoped `monomind` is its single-bin alias. */
export const MCP_SCOPED_PACKAGE = '@monoes/monomindcli';

/**
 * Environment every generated npx launch carries (#853). npm 12 skips
 * dependency install scripts unless allow-listed, and `npx` has no project
 * package.json to hold an `allowScripts` field, so the documented one-off
 * mechanism is the `allow-scripts` config; without it `better-sqlite3`'s
 * native binary is never built and every monograph tool fails. Older npm
 * ignores the unknown key.
 *
 * npx checks the registry on a start even for an exact pin, and with no network
 * npm's default retry backoff (10 s, then 60 s) delays the server about 70 s
 * before it falls back to its cache; the two retry timeouts make that about
 * 1.5 s. Not `prefer_offline`: npm then never refetches metadata that lacks a
 * newer pin, and the start fails with ETARGET.
 */
export const MCP_NPM_ENV: Readonly<Record<string, string>> = {
  npm_config_update_notifier: 'false',
  npm_config_allow_scripts: 'better-sqlite3',
  npm_config_fetch_retry_mintimeout: '100',
  npm_config_fetch_retry_maxtimeout: '1000',
};

/** The `pin` value that opts out of pinning (`init --pin latest` / `--no-pin`). */
export const MCP_FLOATING_PIN = 'latest';

/**
 * The command line is identical across platforms; Windows needs cmd.exe so
 * npm's executable shim is resolved consistently by every supported client.
 *
 * The default pins to the running CLI's version (issue #419): a floating
 * `@latest` re-resolves the dist-tag on every start (3–4 s), can hang on a cold
 * npx cache past the client's startup timeout, and drifts mid-session. Passing
 * `latest` opts into the unscoped `monomind@latest`, which declares a single
 * bin, so `npx -y monomind@latest mcp start` resolves. An exact pin has
 * to name the scoped package, and that package declares three bins — npx then
 * refuses with "could not determine executable to run" (issue #312). Selecting
 * the package with `--package=` and the bin positionally is the form that works
 * against every already-published version, including those predating the
 * package-named bin.
 */
/**
 * The `npx` prefix that runs the monomind bin: pinned to `pin` (default the
 * running CLI) or the floating `monomind@latest` when `pin` is `latest`.
 */
export function monomindNpxArgs(pin: string = VERSION): string[] {
  return pin === MCP_FLOATING_PIN
    ? ['npx', '-y', 'monomind@latest']
    : ['npx', '-y', `--package=${MCP_SCOPED_PACKAGE}@${pin}`, 'monomind'];
}

/** {@link monomindNpxArgs} as one line, for the command hints in generated guidance. */
export function monomindNpx(pin?: string): string {
  return monomindNpxArgs(pin).join(' ');
}

export function mcpCommand(
  _platform: PlatformAdapter['id'],
  os: NodeJS.Platform = process.platform,
  pin: string = VERSION,
): string[] {
  const command = [...monomindNpxArgs(pin), 'mcp', 'start'];
  return os === 'win32' ? ['cmd', '/c', ...command] : command;
}

/**
 * The single source of truth for every `claude mcp add monomind -- …` hint the
 * CLI prints, so a doctor fix, `mcp verify` and the generated CLAUDE.md can
 * never drift from what `init` actually writes.
 */
export function mcpAddHint(pin?: string, os: NodeJS.Platform = process.platform): string {
  return `claude mcp add monomind -- ${mcpCommand('claude', os, pin).join(' ')}`;
}

/**
 * Convert the portable stdio command into the schema used by the target.
 * OpenCode expects its command as an array, while the other JSON MCP clients
 * use the conventional command-plus-args form.
 */
export function mcpServerEntry(
  platform: PlatformAdapter['id'],
  env: Readonly<Record<string, string>> = {},
  os: NodeJS.Platform = process.platform,
  pin?: string,
): Record<string, unknown> {
  const command = mcpCommand(platform, os, pin);
  if (platform === 'opencode') {
    return { type: 'local', command, enabled: true, environment: { ...env } };
  }

  const [executable, ...args] = command;
  return { command: executable, args, env: { ...env } };
}

/**
 * Emit a mergeable named entry only when the adapter's evidence-gated MCP
 * capability and its requested scope both declare a concrete configuration
 * location. Path resolution and mutation deliberately remain in operations.
 */
export function renderMcpArtifacts(
  adapter: PlatformAdapter,
  options: McpRenderOptions,
): McpRenderResult {
  if (adapter.capabilities.mcp !== 'native') {
    return {
      intents: [],
      diagnostics: [
        `${adapter.displayName}: MCP is ${adapter.capabilities.mcp}; use the Monomind CLI fallback`,
      ],
    };
  }

  const location = adapter.paths.locations.mcp?.[options.scope];
  if (!location || location === 'discovery' || location === 'cli_fallback') {
    return {
      intents: [],
      diagnostics: [
        `${adapter.displayName}: no declared ${options.scope} MCP location; no artifact was generated`,
      ],
    };
  }
  if (!location.entryPath?.length) {
    return {
      intents: [],
      diagnostics: [
        `${adapter.displayName}: MCP location has no named entry path; no artifact was generated`,
      ],
    };
  }

  return {
    intents: [
      {
        kind: 'mcp',
        locationKey: 'mcp',
        content: JSON.stringify(mcpServerEntry(adapter.id, options.env, options.os, options.pin)),
        scope: options.scope,
        replace: 'named_entry',
        entryPath: location.entryPath,
        format: location.format,
      },
    ],
    diagnostics: [],
  };
}
