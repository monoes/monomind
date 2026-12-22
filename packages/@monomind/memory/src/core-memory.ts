/**
 * Portable project core-memory block (`.monomind/memory/core.md`).
 *
 * Strictly capped at 2 KB (2048 UTF-8 bytes, ~500 tokens) so it stays a
 * compact, high-signal, cross-host project memory block shared across Claude
 * Code, Codex, OpenCode, Antigravity, and other hosts via SessionStart.
 *
 * All mutations write atomically via temp-file + rename and reject symlinks,
 * null bytes, ambiguous patches, hash mismatches, and over-budget payloads
 * before touching disk.
 *
 * @module @monomind/memory/core-memory
 */

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeFileAtomicSync } from './atomic-file.js';
import { monomindDir } from './setup-dir.js';

export const CORE_MEMORY_MAX_BYTES = 2048;

export interface CoreMemoryState {
  exists: boolean;
  path: string;
  content: string;
  bytes: number;
  maxBytes: number;
  remainingBytes: number;
  hash: string;
}

export type CoreMemoryPatch =
  | { mode: 'read' }
  | { mode: 'replace'; content: string; expectedHash?: string }
  | { mode: 'append'; content: string; expectedHash?: string }
  | { mode: 'patch'; oldText: string; newText: string; expectedHash?: string }
  | { mode: 'clear'; expectedHash?: string };

export interface CoreMemoryPatchResult extends CoreMemoryState {
  success: boolean;
  error?: string;
  conflict?: boolean;
  overflowBytes?: number;
}

export interface CoreMemoryInjection {
  path: string;
  content: string;
  bytes: number;
  maxBytes: number;
  truncated: boolean;
}

export function coreMemoryPath(projectRoot: string): string {
  return join(monomindDir(projectRoot), 'memory', 'core.md');
}

function contentHash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 16);
}

/** Truncate a UTF-8 string to at most `maxBytes` without splitting a multi-byte character. */
export function truncateUtf8Bytes(input: string, maxBytes: number): string {
  const buf = Buffer.from(input, 'utf8');
  if (buf.length <= maxBytes) return input;
  let end = maxBytes;
  // Walk back past UTF-8 continuation bytes (10xxxxxx) to a character boundary.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString('utf8');
}

function assertNotSymlink(filePath: string): string | null {
  try {
    if (lstatSync(filePath).isSymbolicLink()) {
      return `Refusing to access symlink at ${filePath}`;
    }
  } catch {
    // ENOENT is fine
  }
  return null;
}

export function readCoreMemory(projectRoot: string): CoreMemoryState {
  const filePath = coreMemoryPath(projectRoot);
  if (!existsSync(filePath) || assertNotSymlink(filePath) !== null) {
    return {
      exists: false,
      path: filePath,
      content: '',
      bytes: 0,
      maxBytes: CORE_MEMORY_MAX_BYTES,
      remainingBytes: CORE_MEMORY_MAX_BYTES,
      hash: contentHash(''),
    };
  }
  const content = readFileSync(filePath, 'utf8');
  const bytes = Buffer.byteLength(content, 'utf8');
  return {
    exists: true,
    path: filePath,
    content,
    bytes,
    maxBytes: CORE_MEMORY_MAX_BYTES,
    remainingBytes: Math.max(0, CORE_MEMORY_MAX_BYTES - bytes),
    hash: contentHash(content),
  };
}

export function patchCoreMemory(
  projectRoot: string,
  patch: CoreMemoryPatch,
): CoreMemoryPatchResult {
  const filePath = coreMemoryPath(projectRoot);
  const symErr = assertNotSymlink(filePath);
  if (symErr) {
    return {
      success: false,
      exists: false,
      path: filePath,
      content: '',
      bytes: 0,
      maxBytes: CORE_MEMORY_MAX_BYTES,
      remainingBytes: CORE_MEMORY_MAX_BYTES,
      hash: contentHash(''),
      error: symErr,
    };
  }

  const current = readCoreMemory(projectRoot);
  if (patch.mode === 'read') {
    return { ...current, success: true };
  }

  if (patch.expectedHash !== undefined && patch.expectedHash !== current.hash) {
    return {
      ...current,
      success: false,
      conflict: true,
      error: `Core memory changed concurrently (expected hash ${patch.expectedHash}, current ${current.hash}). Re-read and retry.`,
    };
  }

  let next: string;
  if (patch.mode === 'clear') {
    next = '';
  } else if (patch.mode === 'replace') {
    next = patch.content;
  } else if (patch.mode === 'append') {
    if (patch.content.length === 0) return { ...current, success: true };
    const sep =
      current.content.length > 0 &&
      !current.content.endsWith('\n') &&
      !patch.content.startsWith('\n')
        ? '\n'
        : '';
    next = `${current.content}${sep}${patch.content}`;
  } else {
    if (!patch.oldText) {
      return { ...current, success: false, error: 'patch mode requires a non-empty oldText' };
    }
    const first = current.content.indexOf(patch.oldText);
    if (first === -1) {
      return { ...current, success: false, error: 'oldText not found in core memory' };
    }
    if (current.content.indexOf(patch.oldText, first + patch.oldText.length) !== -1) {
      return {
        ...current,
        success: false,
        error: 'oldText matched multiple locations (ambiguous); include more surrounding context',
      };
    }
    next =
      current.content.slice(0, first) +
      patch.newText +
      current.content.slice(first + patch.oldText.length);
  }

  if (next.includes('\0')) {
    return { ...current, success: false, error: 'Core memory must not contain null bytes' };
  }

  const nextBytes = Buffer.byteLength(next, 'utf8');
  if (nextBytes > CORE_MEMORY_MAX_BYTES) {
    return {
      ...current,
      success: false,
      overflowBytes: nextBytes - CORE_MEMORY_MAX_BYTES,
      error: `Core memory exceeds the ${CORE_MEMORY_MAX_BYTES}-byte (2 KB) cap: got ${nextBytes} bytes (${nextBytes - CORE_MEMORY_MAX_BYTES} bytes over). Condense or move details to archival memory.`,
    };
  }

  mkdirSync(dirname(filePath), { recursive: true });
  writeFileAtomicSync(filePath, next, 'utf8');

  return {
    success: true,
    exists: true,
    path: filePath,
    content: next,
    bytes: nextBytes,
    maxBytes: CORE_MEMORY_MAX_BYTES,
    remainingBytes: CORE_MEMORY_MAX_BYTES - nextBytes,
    hash: contentHash(next),
  };
}

/** Read and cap core memory for SessionStart injection. Returns null when absent or blank. */
export function formatCoreMemoryForInjection(projectRoot: string): CoreMemoryInjection | null {
  const state = readCoreMemory(projectRoot);
  if (!state.exists || state.content.trim().length === 0) return null;
  const truncated = state.bytes > CORE_MEMORY_MAX_BYTES;
  const content = truncated
    ? truncateUtf8Bytes(state.content, CORE_MEMORY_MAX_BYTES)
    : state.content;
  return {
    path: state.path,
    content,
    bytes: Buffer.byteLength(content, 'utf8'),
    maxBytes: CORE_MEMORY_MAX_BYTES,
    truncated,
  };
}
