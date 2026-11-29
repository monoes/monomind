import type { MCPTool } from '../types.js';
import { getProjectCwd } from '../types.js';
import { declaredAt, includeTestsProperty } from './impact-tools-shared.js';
import { fitted, pageArgs, rowsFor } from './listing.js';
import { getDbPath, text } from './shared.js';

// ── monograph_route_map ───────────────────────────────────────────────────────

const ROUTE_ROWS = 50;

export const monographRouteMapTool: MCPTool = {
  name: 'monograph_route_map',
  description:
    'List all HTTP routes in the codebase with their handler info. Supports filtering by URL prefix or HTTP method.',
  inputSchema: {
    type: 'object',
    properties: {
      prefix: {
        type: 'string',
        description: 'Filter routes whose path contains this prefix (e.g. /api)',
      },
      method: {
        type: 'string',
        description: 'Filter by HTTP method: GET, POST, PUT, DELETE, PATCH, ANY',
      },
      includeMiddleware: {
        type: 'boolean',
        description: 'Include middleware/use routes (default: false)',
      },
      includeTests: includeTestsProperty,
      limit: { type: 'number' },
      offset: { type: 'number' },
    },
  },
  handler: async (input) => {
    const { openDb, closeDb } = await import('@monoes/monograph');
    const { getMonographRouteMap } = await import('@monoes/monograph');
    const db = openDb(getDbPath(), { fileMustExist: true });
    try {
      const result = getMonographRouteMap(db, {
        prefix: input.prefix as string | undefined,
        method: input.method as string | undefined,
        includeMiddleware: input.includeMiddleware as boolean | undefined,
        includeTests: input.includeTests === true,
      });
      const hidden =
        result.excludedTests > 0
          ? `\n  ${result.excludedTests} in test files not listed: includeTests=true`
          : '';
      if (result.routes.length === 0)
        return text(`No routes found. Run monograph_build first or adjust your filters.${hidden}`);
      const page = pageArgs(input);
      const render = (scale: number): string => {
        const shown = result.routes.slice(
          page.offset,
          page.offset + rowsFor(page, ROUTE_ROWS, scale),
        );
        const lines = [`Routes (${result.total} total):`];
        for (const r of shown) {
          const handler = r.handlerName
            ? ` → ${r.handlerName}  (${declaredAt(r.handlerFile, r.handlerLine)})`
            : '';
          const mw =
            r.middlewareChain.length > 0 ? `  middleware: ${r.middlewareChain.join(' → ')}` : '';
          lines.push(`  ${r.method} ${r.path}  ${declaredAt(r.filePath, r.line)}${handler}${mw}`);
        }
        const next = page.offset + shown.length;
        if (next < result.routes.length) {
          lines.push(
            `  … ${result.routes.length - next} more: offset=${next}, or narrow with prefix or method`,
          );
        }
        return lines.join('\n') + hidden;
      };
      return text(fitted(render));
    } finally {
      closeDb(db);
    }
  },
};

// ── monograph_shape_check ─────────────────────────────────────────────────────

// ── monograph_shape_check ─────────────────────────────────────────────────────

export const monographShapeCheckTool: MCPTool = {
  name: 'monograph_shape_check',
  description:
    'Validate API route response shapes: checks that handler return keys match consumer property accesses. Detects shape mismatches between producer and consumer.',
  inputSchema: {
    type: 'object',
    properties: {
      route: { type: 'string', description: 'Filter by route path substring (e.g. /api/users)' },
      file: { type: 'string', description: 'Filter by source file path substring' },
    },
  },
  handler: async (input) => {
    const { openDb, closeDb } = await import('@monoes/monograph');
    const { getShapeCheck } = await import('@monoes/monograph');
    const db = openDb(getDbPath(), { fileMustExist: true });
    const repoPath = getProjectCwd();
    try {
      const result = getShapeCheck(db, repoPath, {
        route: input.route as string | undefined,
        file: input.file as string | undefined,
      });
      // Render as structured text so LLMs can act on it directly without parsing JSON.
      const lines: string[] = [];
      lines.push(`Shape check: ${result.message}`);
      if (result.route) {
        const handlerLoc = result.route.handlerFile
          ? `  Handler: ${result.route.handlerName}  [${result.route.handlerFile}]`
          : `  Handler: ${result.route.handlerName}`;
        lines.push(`Route: ${result.route.method} ${result.route.path}`);
        lines.push(handlerLoc);
      }
      if (result.shape.returnedKeys.length > 0) {
        lines.push(`  Returned keys: ${result.shape.returnedKeys.join(', ')}`);
      }
      if (result.shape.accessedKeys.length > 0) {
        lines.push(`  Accessed keys: ${result.shape.accessedKeys.join(', ')}`);
      }
      if (result.shape.mismatches.length > 0) {
        lines.push(
          `  Mismatches (accessed but not returned): ${result.shape.mismatches.join(', ')}`,
        );
      }
      if (result.shape.extra.length > 0) {
        lines.push(`  Unused returned keys: ${result.shape.extra.join(', ')}`);
      }
      if (result.consumers.length > 0) {
        lines.push(`  Consumers (${result.consumers.length}):`);
        for (const c of result.consumers.slice(0, 10)) {
          lines.push(`    - ${c.name}  [${c.filePath}]`);
        }
        if (result.consumers.length > 10) {
          lines.push(`    … ${result.consumers.length - 10} more`);
        }
      }
      return text(lines.join('\n'));
    } finally {
      closeDb(db);
    }
  },
};
