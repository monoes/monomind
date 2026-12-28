import { readFileSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import { insertEdges } from '../../storage/edge-store.js';
import { insertNodes } from '../../storage/node-store.js';
import type { MonographEdge, MonographNode } from '../../types.js';
import { makeId, toNormLabel } from '../../types.js';
import type { PipelinePhase } from '../types.js';
import {
  callArgumentSpans,
  createHandlerResolver,
  FORWARDED_REASON,
  type InlineHandler,
  isHandlerName,
  lineOf,
  parseInlineHandler,
  WRAPPED_REASON,
  wrappedHandler,
} from './handler-resolver.js';
import type { StructureOutput } from './structure.js';

// ── Constants ─────────────────────────────────────────────────────────────────

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

// Next.js pages dir (classic router)
const PAGES_RE = /^(?:src\/)?pages\//;
// Next.js app router route files — support both project root and src/ layout
const APP_ROUTE_RE = /^(?:src\/)?app\/(.*\/)?route\.(ts|tsx|mts|cts|js|jsx)$/;

// Express/Fastify route methods
const _EXPRESS_METHODS = ['get', 'post', 'put', 'delete', 'patch', 'use'] as const;
type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'ANY';

// ── Output types ──────────────────────────────────────────────────────────────

export interface RouteEntry {
  method: string;
  path: string;
  handlerNodeId?: string;
  filePath: string;
  routeNodeId: string;
  middlewareChain: string[];
}

export interface RoutesOutput {
  routeRegistry: RouteEntry[];
}

// ── Phase ─────────────────────────────────────────────────────────────────────

export const routesPhase: PipelinePhase<RoutesOutput> = {
  name: 'routes',
  // After scope-resolution, whose import edges lead to imported handlers.
  deps: ['parse', 'structure', 'scope-resolution'],
  async execute(ctx, deps) {
    const { fileNodes } = deps.get('structure') as StructureOutput;
    const routeRegistry: RouteEntry[] = [];
    const routeNodes: MonographNode[] = [];
    const handlesEdges: MonographEdge[] = [];
    const resolve = ctx.db ? createHandlerResolver(ctx.db) : undefined;

    function addRoute(relPath: string, ext: string, route: DetectedRoute, localOnly = false) {
      const routeNodeId = makeId('route', route.method, route.path, relPath);
      const name = `${route.method} ${route.path}`;
      const routeNode: MonographNode = {
        id: routeNodeId,
        label: 'Route',
        name,
        normLabel: toNormLabel(name),
        filePath: relPath,
        startLine: route.line,
        endLine: route.line,
        isExported: false,
        language: langFromExt(ext),
      };
      routeNodes.push(routeNode);

      const entry: RouteEntry = {
        method: route.method,
        path: route.path,
        filePath: relPath,
        routeNodeId,
        middlewareChain: [],
      };
      const reason = route.handlerName
        ? undefined
        : route.wrapped
          ? WRAPPED_REASON
          : FORWARDED_REASON;
      const wanted = route.handlerName ?? route.wrapped ?? route.inline?.delegate;
      const target = wanted ? resolve?.(relPath, wanted) : undefined;
      if (target && !(localOnly && target.imported)) {
        // A function that only forwards to another, or a wrapped one, is not named as the handler: INFERRED.
        const forwarded = reason !== undefined;
        handlesEdges.push({
          id: makeId(routeNodeId, target.id, 'handles_route'),
          sourceId: routeNodeId,
          targetId: target.id,
          relation: 'HANDLES_ROUTE',
          confidence: target.imported || forwarded ? 'INFERRED' : 'EXTRACTED',
          confidenceScore: target.imported || forwarded ? 0.7 : 0.9,
          ...(reason ? { reason } : {}),
        });
        entry.handlerNodeId = target.id;
      }
      // An inline function with no one to forward to is its own handler: the
      // graph attributes the calls inside it to the function around it.
      routeNode.properties = {
        inlineHandler:
          route.inline && !entry.handlerNodeId
            ? { startLine: route.inline.startLine, endLine: route.inline.endLine }
            : null,
      };
      routeRegistry.push(entry);
    }

    for (const fileNode of fileNodes) {
      const relPath = fileNode.filePath ?? '';
      const ext = extname(relPath).toLowerCase();

      if (!CODE_EXTENSIONS.has(ext)) continue;

      const source = safeReadSource(`${ctx.repoPath}/${relPath}`, ctx.options.maxFileSizeBytes);

      // ── 1. Next.js file-based routing ──────────────────────────────────────
      const isNextPages = PAGES_RE.test(relPath);
      const isNextAppRoute = APP_ROUTE_RE.test(relPath);

      if (isNextPages || isNextAppRoute) {
        const defaultExport = source?.search(/export\s+default\b/) ?? -1;
        addRoute(relPath, ext, {
          method: 'ANY',
          path: isNextPages ? pagesPathToRoute(relPath) : appPathToRoute(relPath),
          line: source && defaultExport >= 0 ? lineOf(source, defaultExport) : 1,
          handlerName: source ? extractDefaultExportName(source) : undefined,
        });
        continue;
      }

      if (!source) continue;

      // ── 2. Express / Fastify app.METHOD() style ────────────────────────────
      for (const route of extractExpressRoutes(source, relPath, ext)) {
        addRoute(relPath, ext, route);
      }

      // ── 3. NestJS / TypeScript decorator routing ───────────────────────────
      // A decorated handler is a method of the same file.
      for (const route of extractNestRoutes(source, relPath, ext)) {
        addRoute(relPath, ext, route, true);
      }
    }

    if (ctx.db) {
      insertNodes(ctx.db, routeNodes);
      insertEdges(ctx.db, handlesEdges);
    }

    return { routeRegistry };
  },
};

// ── Path conversion helpers ───────────────────────────────────────────────────

/**
 * Convert a pages/... file path to an HTTP route path.
 * examples:
 *   pages/index.ts         → /
 *   pages/about.ts         → /about
 *   pages/api/users.ts     → /api/users
 *   pages/api/users/[id].ts → /api/users/:id
 *   pages/[[...slug]].ts   → *
 */
export function pagesPathToRoute(relPath: string): string {
  // strip leading 'pages/' and extension
  let path = relPath.replace(/^pages\//, '').replace(/\.(?:[cm]?tsx?|[cm]?jsx?)$/, '');
  // Remove trailing /index
  path = path.replace(/(^|\/)index$/, '');
  // catch-all: [[...param]] or [...param]
  path = path.replace(/\[\[\.\.\.(\w+)\]\]/g, '*');
  path = path.replace(/\[\.\.\.(\w+)\]/g, '*');
  // dynamic segments: [param]
  path = path.replace(/\[(\w+)\]/g, ':$1');
  // strip trailing slash that might result from above
  path = path.replace(/\/$/, '');
  return path ? `/${path}` : '/';
}

/**
 * Convert an app/.../route.ts path to an HTTP route path.
 * examples:
 *   app/route.ts               → /
 *   app/users/route.ts         → /users
 *   app/users/[id]/route.ts    → /users/:id
 */
export function appPathToRoute(relPath: string): string {
  // strip leading 'app/' and trailing '/route.<ext>' or 'route.<ext>'
  let path = relPath
    .replace(/^app\//, '')
    .replace(/\/route\.(?:[cm]?tsx?|[cm]?jsx?)$/, '')
    .replace(/^route\.(?:[cm]?tsx?|[cm]?jsx?)$/, '');
  // catch-all
  path = path.replace(/\[\[\.\.\.(\w+)\]\]/g, '*');
  path = path.replace(/\[\.\.\.(\w+)\]/g, '*');
  // dynamic segments
  path = path.replace(/\[(\w+)\]/g, ':$1');
  path = path.replace(/\/$/, '');
  return path ? `/${path}` : '/';
}

// ── Extract default export name ───────────────────────────────────────────────

/** Returns the exported identifier from `export default function X` or `export default X` */
export function extractDefaultExportName(source: string): string | undefined {
  // export default function handler or export default async function handler
  const fnMatch = source.match(/export\s+default\s+(?:async\s+)?function\s+(\w+)/);
  if (fnMatch) return fnMatch[1];
  // export default identifier (not an object literal or class expression)
  const idMatch = source.match(/export\s+default\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*[;\n]/);
  if (idMatch) return idMatch[1];
  return undefined;
}

// ── Express route extraction ──────────────────────────────────────────────────

interface DetectedRoute {
  method: string;
  path: string;
  line: number;
  handlerName?: string;
  /** The handler is a function written in the call itself. */
  inline?: InlineHandler;
  /** The handler is the one name a wrapper call is given: `wrap(name)`. */
  wrapped?: string;
}

const EXPRESS_ROUTE_RE =
  /(?:app|router|server)\s*\.\s*(get|post|put|delete|patch|use)\s*\(\s*['"]([^'"]+)['"]/gi;

export function extractExpressRoutes(
  source: string,
  _filePath: string,
  _ext: string,
): DetectedRoute[] {
  const results: DetectedRoute[] = [];
  let match: RegExpExecArray | null;
  const re = new RegExp(EXPRESS_ROUTE_RE.source, 'gi');
  while ((match = re.exec(source)) !== null) {
    const httpMethod = match[1].toUpperCase() as HttpMethod;
    const routePath = match[2];
    // Express runs the last argument last: the earlier ones are middleware.
    const args = callArgumentSpans(source, source.indexOf('(', match.index)) ?? [];
    const last = args.length > 1 ? args[args.length - 1] : undefined;
    const inline = last ? parseInlineHandler(last, source) : null;
    const wrapped = last ? wrappedHandler(last.text) : undefined;
    results.push({
      method: httpMethod,
      path: routePath,
      line: lineOf(source, match.index),
      handlerName: last && isHandlerName(last.text) ? last.text : undefined,
      ...(inline ? { inline } : {}),
      ...(wrapped ? { wrapped } : {}),
    });
  }
  return results;
}

// ── NestJS decorator extraction ───────────────────────────────────────────────

const CONTROLLER_RE = /@Controller\(\s*['"]([^'"]*)['"]\s*\)/g;
// Method-level decorators and the following method name
const NEST_METHOD_RE =
  /@(Get|Post|Put|Delete|Patch)\s*\(\s*['"]([^'"]*)['"]\s*\)\s*(?:[\w\s,():?<>[\]|&.]+?\s+)?(\w+)\s*\(/gis;

export function extractNestRoutes(
  source: string,
  _filePath: string,
  _ext: string,
): DetectedRoute[] {
  // Find controller prefix (use first @Controller decorator found)
  let controllerPrefix = '';
  const ctrlMatch = CONTROLLER_RE.exec(source);
  if (ctrlMatch) {
    controllerPrefix = ctrlMatch[1].replace(/\/$/, '');
  }
  // Reset lastIndex
  CONTROLLER_RE.lastIndex = 0;

  const results: DetectedRoute[] = [];
  let match: RegExpExecArray | null;
  const re = new RegExp(NEST_METHOD_RE.source, 'gis');
  while ((match = re.exec(source)) !== null) {
    const httpMethod = match[1].toUpperCase();
    const methodPath = match[2].replace(/^\//, '');
    const handlerName = match[3];
    const full = controllerPrefix
      ? `/${controllerPrefix}/${methodPath}`.replace(/\/+/g, '/')
      : `/${methodPath}`;
    const line = lineOf(source, match.index);
    results.push({ method: httpMethod, path: full, line, handlerName });
  }
  return results;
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
  if (ext === '.ts' || ext === '.tsx' || ext === '.mts' || ext === '.cts') return 'typescript';
  if (ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs') return 'javascript';
  return 'unknown';
}
