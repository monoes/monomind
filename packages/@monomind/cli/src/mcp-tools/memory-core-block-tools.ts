/**
 * MCP tool for the portable cross-host project core-memory block
 * (`.monomind/memory/core.md`), strictly capped at 2 KB (2048 UTF-8 bytes)
 * and injected at SessionStart.
 */

import type { CoreMemoryPatch } from '@monoes/memory';
import { sanitizeError } from '../utils/input-guards.js';
import { getProjectCwd, type MCPTool } from './types.js';

type PatchMode = 'read' | 'patch' | 'replace' | 'append' | 'clear';

function resolveMode(params: Record<string, unknown>): PatchMode | null {
  const explicit = typeof params.mode === 'string' ? params.mode.trim().toLowerCase() : undefined;
  if (explicit) {
    if (
      explicit === 'read' ||
      explicit === 'patch' ||
      explicit === 'replace' ||
      explicit === 'append' ||
      explicit === 'clear'
    ) {
      return explicit;
    }
    return null;
  }
  if (typeof params.old_text === 'string') return 'patch';
  if (typeof params.content === 'string') return 'replace';
  return 'read';
}

export const memoryCorePatch: MCPTool = {
  name: 'memory_core_patch',
  description:
    'Read or edit the cross-host project core memory (.monomind/memory/core.md, max 2 KB, injected at SessionStart).',
  inputSchema: {
    type: 'object',
    properties: {
      mode: {
        type: 'string',
        enum: ['read', 'patch', 'replace', 'append', 'clear'],
        description: 'Default: patch with old_text, replace with content, else read',
      },
      content: {
        type: 'string',
        description: 'Text for replace or append',
      },
      old_text: {
        type: 'string',
        description: 'Exact unique text to patch',
      },
      new_text: {
        type: 'string',
        description: 'Its replacement; empty deletes',
      },
      expected_hash: {
        type: 'string',
        description: 'Hash from a prior call, to detect concurrent edits',
      },
    },
  },
  handler: async (params: Record<string, unknown>) => {
    try {
      const mode = resolveMode(params);
      if (!mode) {
        return {
          success: false,
          error: 'Invalid mode: expected one of read, patch, replace, append, clear',
        };
      }

      const expectedHash =
        typeof params.expected_hash === 'string' && params.expected_hash.length > 0
          ? params.expected_hash
          : undefined;

      // Validate external content on write modes (fail-closed, matching memory_pattern-store).
      const writeText =
        mode === 'replace' || mode === 'append'
          ? typeof params.content === 'string'
            ? params.content
            : null
          : mode === 'patch'
            ? typeof params.new_text === 'string'
              ? params.new_text
              : null
            : '';

      if ((mode === 'replace' || mode === 'append') && writeText === null) {
        return { success: false, error: `${mode} mode requires a string content parameter` };
      }
      if (mode === 'patch' && (typeof params.old_text !== 'string' || writeText === null)) {
        return { success: false, error: 'patch mode requires string old_text and new_text' };
      }

      let memoryMod: typeof import('@monoes/memory');
      try {
        memoryMod = await import('@monoes/memory');
      } catch {
        return {
          success: false,
          error:
            'Optional package @monoes/memory is not available; install @monoes/memory to use memory_core_patch',
        };
      }
      const { CORE_MEMORY_MAX_BYTES, patchCoreMemory } = memoryMod;

      if (writeText && writeText.length > 0) {
        if (Buffer.byteLength(writeText, 'utf8') > CORE_MEMORY_MAX_BYTES * 4) {
          return {
            success: false,
            error: `Input exceeds maximum allowed length for core memory (${CORE_MEMORY_MAX_BYTES} bytes cap)`,
          };
        }
        const { validateExternalContent } = await import('../utils/input-guards.js');
        const check = await validateExternalContent(writeText, 'memory_core_patch');
        if (!check.safe) {
          return {
            success: false,
            error: `Injection guard: ${check.reason}`,
            injectionDetected: true,
          };
        }
      }

      let patch: CoreMemoryPatch;
      if (mode === 'read') {
        patch = { mode: 'read' };
      } else if (mode === 'clear') {
        patch = { mode: 'clear', expectedHash };
      } else if (mode === 'replace' || mode === 'append') {
        patch = { mode, content: params.content as string, expectedHash };
      } else {
        patch = {
          mode: 'patch',
          oldText: params.old_text as string,
          newText: params.new_text as string,
          expectedHash,
        };
      }

      return patchCoreMemory(getProjectCwd(), patch);
    } catch (error) {
      return { success: false, error: sanitizeError(error) };
    }
  },
};
