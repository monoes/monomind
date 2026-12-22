/**
 * Isolated worker thread for `monomind_query_script`.
 *
 * Executes one untrusted JS snippet inside a fresh V8 isolate (`Worker`) and a
 * hardened `node:vm` context with:
 * - Null-prototype global object (no host prototypes, no require/process/fs/fetch)
 * - `codeGeneration: { strings: false, wasm: false }` (blocks eval / Function / WASM)
 * - Dynamic `import()` disabled unconditionally
 * - Strict VM-realm helper wrappers exchanging JSON strings only (no host objects
 *   or host Errors ever cross into the VM realm)
 * - Read-only SQLite connections closed in `finally`
 * - Strict 4 KB output cap and CPU/wall timeout enforcement
 */

import vm from 'node:vm';
import { parentPort, workerData } from 'node:worker_threads';
import { ReadOnlyQueryHost } from './query-script-helpers.js';
import type { QueryScriptWorkerData, QueryScriptWorkerResult } from './query-script-types.js';

// Never let anything in the worker touch the MCP stdio protocol stream.
process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;

const BOOTSTRAP_SOURCE = `
'use strict';
(function __init(hostCall) {
  const _stringify = JSON.stringify;
  const _parse = JSON.parse;
  const _Error = Error;
  const _freeze = Object.freeze;
  const _define = Object.defineProperty;

  const callHost = (op, args) => {
    const raw = hostCall(op, _stringify(args));
    const parsed = _parse(raw);
    if (!parsed || parsed.ok !== true) {
      throw new _Error(String((parsed && parsed.error) || 'Helper call failed'));
    }
    return parsed.data;
  };

  const monograph = _freeze({
    search: (query, opts) => callHost('monograph.search', [query, opts]),
    callers: (target, opts) => callHost('monograph.callers', [target, opts]),
    callees: (target, opts) => callHost('monograph.callees', [target, opts]),
    tests: (target, opts) => callHost('monograph.tests', [target, opts]),
    impact: (target, opts) => callHost('monograph.impact', [target, opts]),
  });

  const searchDocs = (query, opts) => callHost('secondBrain.searchDocs', [query, opts]);
  const secondBrain = _freeze({ searchDocs });

  const searchKg = (query, opts) => callHost('kg.search', [query, opts]);
  const kg = _freeze({ search: searchKg });

  const expose = (name, value) => {
    _define(globalThis, name, {
      value,
      writable: false,
      enumerable: true,
      configurable: false,
    });
  };

  expose('monograph', monograph);
  expose('secondBrain', secondBrain);
  expose('kg', kg);
  expose('searchDocs', searchDocs);
  expose('searchKg', searchKg);

  return function __serializeResult(value) {
    if (value === undefined) return 'null';
    const encoded = _stringify(value);
    if (encoded === undefined) return 'null';
    return encoded;
  };
})
`;

function rejectDynamicImport(): never {
  throw new Error('Dynamic import is disabled in monomind_query_script sandbox');
}

async function run(): Promise<void> {
  const data = workerData as QueryScriptWorkerData;
  const post = (result: QueryScriptWorkerResult) => {
    parentPort?.postMessage(result);
  };

  let host: ReadOnlyQueryHost | null = null;

  try {
    const sandbox = Object.create(null) as Record<string, unknown>;
    const context = vm.createContext(sandbox, {
      name: 'monomind-query-script',
      codeGeneration: { strings: false, wasm: false },
    });

    const bootstrapScript = new vm.Script(BOOTSTRAP_SOURCE, {
      filename: 'query-script-bootstrap.js',
    });
    const initFn = bootstrapScript.runInContext(context, { timeout: 500 }) as (
      hostCall: (op: string, argsJson: string) => string,
    ) => (value: unknown) => string;

    // Compile the user snippet inside an async IIFE in strict mode before starting the CPU timer.
    const wrapped = `'use strict';\n(async () => {\n${data.code}\n})()`;
    const userScript = new vm.Script(wrapped, {
      filename: 'query-script-user.js',
      importModuleDynamically: rejectDynamicImport as any,
    });

    // Signal readiness to parent so the CPU/wall timeout measures script execution,
    // not worker/loader startup overhead.
    parentPort?.postMessage({ ready: true });
    const deadlineMs = Date.now() + data.timeoutMs;
    host = new ReadOnlyQueryHost({
      monographDbPath: data.monographDbPath,
      memoryDbPath: data.memoryDbPath,
      globalBrainDbPath: data.globalBrainDbPath,
      maxHelperCalls: data.maxHelperCalls,
      deadlineMs,
    });
    const activeHost = host;
    const serializeResult = initFn((op: string, argsJson: string) =>
      activeHost.dispatch(op, argsJson),
    );

    const remaining = Math.max(1, deadlineMs - Date.now());
    const execPromise = Promise.resolve(
      userScript.runInContext(context, {
        timeout: remaining,
        breakOnSigint: false,
      }),
    );

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Query script timed out after ${data.timeoutMs}ms CPU/wall cap`));
      }, remaining);
    });

    let value: unknown;
    try {
      value = await Promise.race([execPromise, timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
    }

    // Serialize inside the VM realm so any user-defined toJSON/Proxy executes
    // within the sandbox rather than on the host.
    const json = serializeResult(value);
    const bytes = Buffer.byteLength(json, 'utf8');
    if (bytes > data.maxOutputBytes) {
      post({
        ok: false,
        error: `Output exceeds ${data.maxOutputBytes}-byte (4 KB) cap (${bytes} bytes). Filter or summarize results inside the script.`,
        helperCalls: activeHost.helperCalls,
      });
      return;
    }

    post({ ok: true, json, helperCalls: activeHost.helperCalls });
  } catch (err) {
    // Errors thrown inside the VM belong to the VM realm, so `err instanceof Error`
    // is false on the host realm. Read `.message` safely as a string.
    let message = 'Query script execution failed';
    if (typeof err === 'string' && err) {
      message = err;
    } else if (err && typeof err === 'object') {
      const rec = err as { message?: unknown; code?: unknown };
      if (typeof rec.message === 'string' && rec.message) {
        message = rec.message;
      } else if (typeof rec.code === 'string' && rec.code) {
        message = rec.code;
      }
    }
    post({
      ok: false,
      error: message,
      helperCalls: host?.helperCalls ?? 0,
    });
  } finally {
    host?.dispose();
  }
}

void run();
