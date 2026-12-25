/**
 * Moving the version `.mcp.json`, the other platforms' MCP configs and the
 * generated post-commit hook pin monomind to. Only the exact
 * entry monomind generates (renderers/mcp.ts) is rewritten, only forwards, and
 * never a version the user chose with `init --pin <version>`: a floating
 * `latest`, a custom command and other servers are left alone.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { VERSION } from '../index.js';
import { backup } from '../platform-adapters/mutation.js';
import { MCP_SCOPED_PACKAGE, mcpCommand } from '../platform-adapters/renderers/mcp.js';
import type { FileGuard } from './file-guard.js';
import { atomicWriteFile } from './fs-helpers.js';
import { compareReleases } from './helper-version.js';
import { generatePostCommitHook, generatePostCommitHookBefore235 } from './helpers-core-scripts.js';
import { readInitManifest } from './init-manifest.js';
import { MAX_EXEC_FILE_BYTES } from './shared.js';

const EXACT = /(?:^|[\s=])(?:monomind|@monoes\/monomindcli)@(\d+\.\d+\.\d+(?:-[\w.]+)?)(?=\s|$)/;

type Entry = { command?: unknown; args?: unknown };

const commandLine = (entry: unknown): string[] => {
  const { command, args } = (entry ?? {}) as Entry;
  return [command, ...(Array.isArray(args) ? args : [])].map(String);
};

/** The exact monomind version an MCP entry names, in any command form. */
export function pinnedVersion(entry: unknown): string | undefined {
  return EXACT.exec(commandLine(entry).join(' '))?.[1];
}

/** The pin of an entry that is exactly what monomind generates, else undefined. */
export function generatedPin(entry: unknown): string | undefined {
  const pin = pinnedVersion(entry);
  if (!pin) return undefined;
  const line = JSON.stringify(commandLine(entry));
  return (['linux', 'win32'] as const).some(
    (os) => JSON.stringify(mcpCommand('claude', os, pin)) === line,
  )
    ? pin
    : undefined;
}

export type RepinResult =
  | { status: 'repinned'; from: string; to: string }
  | { status: 'kept'; from: string; why: string }
  | { status: 'none' };

/** Why the monomind entry pinning another version may not be rewritten. */
export function repinRefusal(targetDir: string, entry: unknown): string | undefined {
  const pin = pinnedVersion(entry);
  if (!pin) return undefined;
  if (!generatedPin(entry)) return 'it is not the command monomind generates';
  if (readInitManifest(targetDir)?.mcpUserPin === pin) return 'you chose it with `init --pin`';
  if (compareReleases(pin, VERSION) > 0) return 'it is newer than this install';
  return undefined;
}

/**
 * Point the project's generated monomind entry at this release, backing the
 * file up first. `kept` says why an entry naming another version stays.
 */
export function repinMcpConfig(targetDir: string, backupDir?: string): RepinResult {
  const file = path.join(targetDir, '.mcp.json');
  let parsed: { mcpServers?: Record<string, Entry> };
  try {
    if (fs.statSync(file).size > MAX_EXEC_FILE_BYTES) return { status: 'none' };
    parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return { status: 'none' };
  }
  const entry = parsed?.mcpServers?.monomind;
  const from = pinnedVersion(entry);
  if (!entry || !from || from === VERSION) return { status: 'none' };
  const why = repinRefusal(targetDir, entry);
  if (why) return { status: 'kept', from, why };
  entry.args = (entry.args as string[]).map((arg) =>
    arg === `--package=${MCP_SCOPED_PACKAGE}@${from}`
      ? `--package=${MCP_SCOPED_PACKAGE}@${VERSION}`
      : arg,
  );
  backup(file, targetDir, false, backupDir);
  atomicWriteFile(file, `${JSON.stringify(parsed, null, 2)}\n`);
  return { status: 'repinned', from, to: VERSION };
}

/** Every other project MCP config init writes a pinned monomind server into. */
const PLATFORM_MCP_FILES = ['.codex/config.toml', '.kimi-code/mcp.json', 'opencode.json'];

/** The tail of the generated command, as a JSON or TOML array writes it. */
const GENERATED_ARGS =
  /("-y"\s*,\s*"--package=@monoes\/monomindcli@)(\d+\.\d+\.\d+(?:-[\w.]+)?)("\s*,\s*"monomind"\s*,\s*"mcp"\s*,\s*"start"\s*\])/g;

const movesForward = (targetDir: string, pin: string): boolean =>
  compareReleases(pin, VERSION) < 0 && readInitManifest(targetDir)?.mcpUserPin !== pin;

/**
 * `repinMcpConfig` for the other platforms. The version is swapped in the text,
 * so comments and layout stay. Returns a label per file changed.
 */
export function repinPlatformConfigs(targetDir: string, backupDir?: string): string[] {
  const labels: string[] = [];
  for (const rel of PLATFORM_MCP_FILES) {
    const file = path.join(targetDir, rel);
    if (!fs.existsSync(file) || fs.statSync(file).size > MAX_EXEC_FILE_BYTES) continue;
    let from = '';
    const text = fs.readFileSync(file, 'utf-8');
    const next = text.replace(GENERATED_ARGS, (all, head: string, pin: string, tail: string) => {
      if (!movesForward(targetDir, pin)) return all;
      from = pin;
      return `${head}${VERSION}${tail}`;
    });
    if (next === text) continue;
    backup(file, targetDir, false, backupDir);
    atomicWriteFile(file, next);
    labels.push(`${rel} (monomind server ${from} -> ${VERSION})`);
  }
  return labels;
}

/** Whether `text` is the hook this or an earlier release (before the offline
 *  check of 2.35.0) generated for `pin`. */
const isGeneratedPostCommit = (text: string, pin: string): boolean =>
  text === generatePostCommitHook(pin) || text === generatePostCommitHookBefore235(pin);

/** Move the version in a generated, unedited `post-commit` helper. */
export function repinPostCommitHooks(targetDir: string, guard: FileGuard): string[] {
  const updated: string[] = [];
  for (const rel of ['.claude/helpers/post-commit', '.gemini/helpers/post-commit']) {
    const file = path.join(targetDir, rel);
    if (!fs.existsSync(file) || fs.statSync(file).size > MAX_EXEC_FILE_BYTES) continue;
    const text = fs.readFileSync(file, 'utf-8');
    const pin = /@monoes\/monomindcli@(\d+\.\d+\.\d+(?:-[\w.]+)?)\s/.exec(text)?.[1];
    if (!pin || !movesForward(targetDir, pin) || !isGeneratedPostCommit(text, pin)) continue;
    atomicWriteFile(file, generatePostCommitHook());
    fs.chmodSync(file, 0o755);
    guard.record(file);
    updated.push(rel);
  }
  return updated;
}

export const repinnedLabel = (from: string, to: string): string =>
  `.mcp.json (monomind server ${from} -> ${to})`;

export const keptPinWarning = (from: string, why: string): string =>
  `.mcp.json: the monomind server stays pinned to ${from} while this CLI is ${VERSION} (${why}). ` +
  'The server and the CLI write the same stores; edit the pin if you want them to match.';
