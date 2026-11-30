/**
 * Moving the version `.mcp.json` pins the monomind server to. Only the exact
 * entry monomind generates (renderers/mcp.ts) is rewritten, only forwards, and
 * never a version the user chose with `init --pin <version>`: a floating
 * `latest`, a custom command and other servers are left alone.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { VERSION } from '../index.js';
import { backup } from '../platform-adapters/mutation.js';
import { MCP_SCOPED_PACKAGE, mcpCommand } from '../platform-adapters/renderers/mcp.js';
import { atomicWriteFile } from './fs-helpers.js';
import { compareReleases } from './helper-version.js';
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

export const repinnedLabel = (from: string, to: string): string =>
  `.mcp.json (monomind server ${from} -> ${to})`;

export const keptPinWarning = (from: string, why: string): string =>
  `.mcp.json: the monomind server stays pinned to ${from} while this CLI is ${VERSION} (${why}). ` +
  'The server and the CLI write the same stores; edit the pin if you want them to match.';
