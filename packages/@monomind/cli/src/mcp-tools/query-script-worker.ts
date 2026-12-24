/**
 * Disposable child process for `monomind_query_script`.
 *
 * Executes one untrusted JS snippet inside its own process and a hardened `node:vm` context with:
 * - Null-prototype global object (no host prototypes, no require/process/fs/fetch)
 * - `codeGeneration: { strings: false, wasm: false }` (blocks eval / Function / WASM)
 * - Dynamic `import()` disabled unconditionally
 * - No ArrayBuffer/WebAssembly (off-heap memory escapes the heap cap)
 * - Strict VM-realm helper wrappers exchanging JSON strings only (no host objects
 *   or host Errors ever cross into the VM realm)
 * - Read-only SQLite connections closed in `finally`
 * - Strict 4 KB output cap and CPU/wall timeout enforcement
 */

import vm from 'node:vm';
import { ReadOnlyQueryHost } from './query-script-helpers.js';
import type { QueryScriptWorkerData, QueryScriptWorkerResult } from './query-script-types.js';

// Node would inspect an unhandled reason, running script-defined inspect hooks.
process.on('unhandledRejection', () => {});
process.on('disconnect', () => process.exit(0));

const BOOTSTRAP_SOURCE = `
'use strict';
(function __init(hostCall) {
  const _stringify = JSON.stringify;
  const _parse = JSON.parse;
  const _Error = Error;
  const _freeze = Object.freeze;
  const _define = Object.defineProperty;

  const offHeap = [
    'ArrayBuffer', 'SharedArrayBuffer', 'DataView', 'WebAssembly', 'Atomics',
    'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array',
    'Int32Array', 'Uint32Array', 'Float16Array', 'Float32Array', 'Float64Array',
    'BigInt64Array', 'BigUint64Array',
  ];
  for (const name of offHeap) delete globalThis[name];

  const callHost = (op, args) => {
    const encodedArgs = _stringify(args);
    let raw;
    try {
      raw = hostCall(op, encodedArgs);
    } catch {
      // A stack overflow on entry throws a host-realm error: never pass it on.
      throw new _Error('Helper call failed');
    }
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
  // A primitive, so no host-realm object reaches the script.
  throw 'Dynamic import is disabled in monomind_query_script sandbox';
}

/**
 * `node:vm` alone is not a security boundary: Node can throw host-realm errors
 * into the context (stack overflow, dynamic import), and `.constructor` on one
 * leads to the host `Function`. This process is disposable, so cut that path
 * and freeze the prototypes a leaked object could pollute. The global
 * `Function` stays: better-sqlite3 builds row factories with it.
 */
function lockHostRealm(): void {
  const functionProtos = [
    Function.prototype,
    Object.getPrototypeOf(async () => {}),
    Object.getPrototypeOf(function* () {}),
    Object.getPrototypeOf(async function* () {}),
  ];
  for (const proto of functionProtos) {
    Object.defineProperty(proto, 'constructor', {
      value: undefined,
      writable: false,
      configurable: false,
    });
  }
  // The constructors too: a writable host `Error.prepareStackTrace` hands out
  // the functions on the stack.
  for (const ctor of [Object, Function, Array, Promise, Error, RangeError, TypeError]) {
    Object.freeze(ctor.prototype);
    Object.freeze(ctor);
  }
}

async function run(data: QueryScriptWorkerData): Promise<void> {
  const post = (result: QueryScriptWorkerResult) => {
    process.send?.(result);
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
    process.send?.({ ready: true });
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

process.once('message', (data) => {
  lockHostRealm();
  void run(data as QueryScriptWorkerData);
});
