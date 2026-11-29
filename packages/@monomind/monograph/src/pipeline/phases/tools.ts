import { readFileSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import type Database from 'better-sqlite3';
import { insertEdges } from '../../storage/edge-store.js';
import { insertNodes } from '../../storage/node-store.js';
import type { MonographEdge, MonographNode } from '../../types.js';
import { makeId, toNormLabel } from '../../types.js';
import type { PipelinePhase } from '../types.js';
import {
  callArguments,
  createHandlerResolver,
  type HandlerTarget,
  isHandlerName,
  lineOf,
} from './handler-resolver.js';
import type { StructureOutput } from './structure.js';

// ── Constants ─────────────────────────────────────────────────────────────────

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);

// ── Output types ──────────────────────────────────────────────────────────────

export interface ToolDef {
  name: string;
  filePath: string;
  description?: string;
  handlerNodeId?: string;
  toolNodeId: string;
}

export interface ToolsOutput {
  toolDefs: ToolDef[];
}

// ── Detection regexes ─────────────────────────────────────────────────────────

/** server.tool('name', ...) or server.tool("name", ...) */
const SERVER_TOOL_RE = /server\.tool\(\s*['"]([^'"]+)['"]/g;

/** export const FOO_TOOL = { name: 'foo', description: '...' } */
const EXPORTED_TOOL_CONST_RE =
  /export\s+const\s+\w+[Tt][Oo][Oo][Ll]\w*\s*=\s*\{[^}]*name:\s*['"]([^'"]+)['"]/g;

/** Array variable name pattern: TOOLS, tools, MY_TOOLS, toolsList, etc. (case-insensitive on 'tools') */
const TOOLS_ARRAY_VAR_RE =
  /(?:export\s+)?(?:const|let|var)\s+(\w*[Tt][Oo][Oo][Ll][Ss]?\w*)\s*(?::\s*\w+\[\])?\s*=\s*\[/g;

/** `handler: name` in a tool object; an inline function does not match. */
const HANDLER_PROPERTY_RE = /\bhandler\s*:\s*([A-Za-z_$][\w$.]*)\s*(?=[,}\r\n])/;

/** How far after its name an object-style definition's handler is looked for. */
const MAX_DEFINITION_LENGTH = 4000;

// ── Phase ─────────────────────────────────────────────────────────────────────

export const toolsPhase: PipelinePhase<ToolsOutput> = {
  name: 'tools',
  // After scope-resolution, whose import edges lead to imported handlers.
  deps: ['parse', 'structure', 'scope-resolution'],
  async execute(ctx, deps) {
    const { fileNodes } = deps.get('structure') as StructureOutput;
    const toolDefs: ToolDef[] = [];
    const toolNodes: MonographNode[] = [];
    const handlesEdges: MonographEdge[] = [];
    const findHandler = ctx.db ? handlerFinder(ctx.db) : undefined;

    for (const fileNode of fileNodes) {
      const relPath = fileNode.filePath ?? '';
      const ext = extname(relPath).toLowerCase();

      if (!CODE_EXTENSIONS.has(ext)) continue;

      const source = safeReadSource(`${ctx.repoPath}/${relPath}`, ctx.options.maxFileSizeBytes);
      if (!source) continue;

      // ── Create nodes & edges for each detected tool ───────────────────────
      const detected = detectTools(source);
      for (const [i, tool] of detected.entries()) {
        const toolNodeId = makeId('tool', tool.name, relPath);
        const line = lineOf(source, tool.offset);

        toolNodes.push({
          id: toolNodeId,
          label: 'Tool',
          name: tool.name,
          normLabel: toNormLabel(tool.name),
          filePath: relPath,
          startLine: line,
          endLine: line,
          isExported: true,
          language: langFromExt(ext),
        });

        const def: ToolDef = { name: tool.name, filePath: relPath, toolNodeId };
        // The definition ends where the next one starts.
        const end = Math.min(
          detected[i + 1]?.offset ?? source.length,
          tool.offset + MAX_DEFINITION_LENGTH,
        );
        const target = findHandler?.(relPath, source, tool, end);
        if (target) {
          handlesEdges.push({
            id: makeId(toolNodeId, target.id, 'handles_tool'),
            sourceId: toolNodeId,
            targetId: target.id,
            relation: 'HANDLES_TOOL',
            confidence: target.imported ? 'INFERRED' : 'EXTRACTED',
            confidenceScore: target.imported ? 0.7 : 0.9,
          });
          def.handlerNodeId = target.id;
        }

        toolDefs.push(def);
      }
    }

    if (ctx.db) {
      insertNodes(ctx.db, toolNodes);
      insertEdges(ctx.db, handlesEdges);
    }

    return { toolDefs };
  },
};

// ── Detection ─────────────────────────────────────────────────────────────────

interface DetectedTool {
  name: string;
  /** Where the name is declared in the source. */
  offset: number;
  /** The `(` of the `server.tool(` call, when declared by one. */
  call?: number;
}

/** The tools a file declares, in source order, each name once. */
function detectTools(source: string): DetectedTool[] {
  const detected = new Map<string, DetectedTool>();
  const add = (tool: DetectedTool) => {
    if (!detected.has(tool.name)) detected.set(tool.name, tool);
  };

  // ── 1. server.tool('name', ...) pattern ───────────────────────────────
  for (const m of source.matchAll(SERVER_TOOL_RE)) {
    add({ name: m[1], offset: m.index, call: source.indexOf('(', m.index) });
  }

  // ── 2. Exported constant tool pattern ─────────────────────────────────
  for (const m of source.matchAll(EXPORTED_TOOL_CONST_RE)) {
    // The match ends with the name and its closing quote.
    add({ name: m[1], offset: m.index + m[0].length - m[1].length - 1 });
  }

  // ── 3. TOOLS array pattern ────────────────────────────────────────────
  for (const m of source.matchAll(TOOLS_ARRAY_VAR_RE)) {
    const arrayStart = m.index + m[0].length;
    // Extract the array block (up to 4000 chars to avoid huge allocations)
    const block = source.slice(arrayStart, arrayStart + 4000);
    // Only match if array contains a description property (reduces false positives)
    if (!block.includes('description')) continue;
    // Find all name: 'foo' entries in the block
    for (const nm of block.matchAll(/name:\s*['"]([^'"]+)['"]/g)) {
      add({ name: nm[1], offset: arrayStart + nm.index });
    }
  }

  return [...detected.values()].sort((a, b) => a.offset - b.offset);
}

/**
 * A tool's handler, only where the source ties one to it: the last argument of
 * `server.tool`, a `handler` property or method of its definition, or a function
 * of the same file named after the tool.
 */
function handlerFinder(db: Database.Database) {
  const resolve = createHandlerResolver(db);
  const method = db.prepare(
    `SELECT id FROM nodes WHERE file_path = ? AND name = 'handler' AND label IN ('Function', 'Method')
       AND start_line BETWEEN ? AND ? ORDER BY start_line LIMIT 1`,
  );
  const functions = db.prepare(
    `SELECT id, name FROM nodes WHERE file_path = ? AND label IN ('Function', 'Method')`,
  );
  const plain = (name: string) => name.toLowerCase().replace(/[_-]/g, '');

  return (
    filePath: string,
    source: string,
    tool: DetectedTool,
    end: number,
  ): HandlerTarget | undefined => {
    if (tool.call !== undefined) {
      const last = callArguments(source, tool.call)?.at(-1);
      if (last && isHandlerName(last)) return resolve(filePath, last);
    } else {
      const named = HANDLER_PROPERTY_RE.exec(source.slice(tool.offset, end))?.[1];
      if (named && isHandlerName(named)) return resolve(filePath, named);
      const own = method.get(filePath, lineOf(source, tool.offset), lineOf(source, end - 1)) as
        | { id: string }
        | undefined;
      if (own) return { id: own.id, imported: false };
    }
    const wanted = plain(tool.name);
    const names = [wanted, `${wanted}handler`, `handle${wanted}`];
    const match = (functions.all(filePath) as { id: string; name: string }[]).find((row) =>
      names.includes(plain(row.name)),
    );
    return match && { id: match.id, imported: false };
  };
}

// ── Utilities ─────────────────────────────────────────────────────────────────

function safeReadSource(absPath: string, maxBytes: number): string | undefined {
  try {
    const stat = statSync(absPath);
    if (stat.size > maxBytes) return undefined;
    return readFileSync(absPath, 'utf-8');
  } catch {
    return undefined;
  }
}

function langFromExt(ext: string): string {
  if (ext === '.ts' || ext === '.tsx') return 'typescript';
  if (ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs') return 'javascript';
  return 'unknown';
}
