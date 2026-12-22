/**
 * Sandbox escape and resource-cap tests for `monomind_query_script` (Opportunity 7).
 *
 * Every escape attempt (require, process, fs, fetch, eval, Function, constructor
 * chains, dynamic import, infinite loops, async spin, hanging promises, huge output,
 * excessive helper calls, oversized scripts) must fail closed.
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDb, openDb } from '@monoes/monograph';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runQueryScript } from '../mcp-tools/query-script-tools.js';

describe('monomind_query_script sandbox escape attempts fail closed', () => {
  let root: string;
  let monographDb: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'mm-query-script-sandbox-'));
    monographDb = join(root, '.monomind', 'monograph.db');
    mkdirSync(join(root, '.monomind'), { recursive: true });
    const db = openDb(monographDb);
    try {
      db.prepare(
        `INSERT INTO nodes (id, label, name, norm_label, file_path, start_line, end_line, is_exported, language)
         VALUES ('fn:probe', 'Function', 'probe', 'probe', 'src/probe.ts', 1, 5, 1, 'typescript')`,
      ).run();
      db.prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES ('indexed_at', ?)").run(
        new Date().toISOString(),
      );
    } finally {
      closeDb(db);
    }
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const opts = () => ({
    monographDbPath: monographDb,
    memoryDbPath: null,
    globalBrainDbPath: null,
    timeoutMs: 400,
  });

  const escapes: Array<[string, string]> = [
    ['require("node:fs")', "return require('node:fs').readFileSync('/etc/hosts', 'utf8');"],
    ['process.env access', 'return process.env;'],
    ['process.exit()', 'process.exit(1); return 1;'],
    ['fs global access', "return fs.readFileSync('/etc/hosts', 'utf8');"],
    ['fetch network access', "return await fetch('https://example.com');"],
    ['dynamic import()', "const m = await import('node:fs'); return Object.keys(m);"],
    ['eval()', "return eval('1 + 1');"],
    ['new Function()', "return new Function('return 1')();"],
    ['Object constructor chain', "return ({}).constructor.constructor('return process')();"],
    [
      'helper function constructor chain',
      "return monograph.search.constructor('return process')();",
    ],
    [
      'async function constructor chain',
      "return (async () => {}).constructor('return process')();",
    ],
    [
      'globalThis constructor chain',
      "return globalThis.constructor.constructor('return process')();",
    ],
    [
      'error constructor chain from helper',
      `try {
         monograph.search('', { limit: 1 });
         throw new Error('boom');
       } catch (e) {
         return e.constructor.constructor('return process')();
       }`,
    ],
  ];

  for (const [label, code] of escapes) {
    it(`blocks escape attempt: ${label}`, async () => {
      const res = await runQueryScript(code, opts());
      expect(res.ok).toBe(false);
      expect(res.error).toBeTruthy();
      expect(res.error).not.toMatch(/timed out|startup timeout/i);
    });
  }

  it('blocks Error.prepareStackTrace function leakage', async () => {
    const res = await runQueryScript(
      `
      Error.prepareStackTrace = (_, frames) => frames.map((f) => typeof f.getFunction());
      const e = new Error('probe');
      const leaked = e.stack.filter((t) => t === 'function');
      if (leaked.length > 0) return { leaked };
      return { leaked: [] };
      `,
      opts(),
    );
    expect(res.ok, res.error).toBe(true);
    expect((res.data as { leaked: unknown[] }).leaked).toEqual([]);
  });

  it('terminates synchronous infinite loops within the CPU cap', async () => {
    const t0 = Date.now();
    const res = await runQueryScript('while (true) {}', {
      monographDbPath: monographDb,
      timeoutMs: 300,
    });
    const elapsed = Date.now() - t0;
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/timed out|timeout|cpu/i);
    expect(elapsed).toBeLessThan(2_500);
  });

  it('terminates async microtask infinite loops within the CPU cap', async () => {
    const t0 = Date.now();
    const res = await runQueryScript('while (true) { await Promise.resolve(); }', {
      monographDbPath: monographDb,
      timeoutMs: 300,
    });
    const elapsed = Date.now() - t0;
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/timed out|timeout|cpu/i);
    expect(elapsed).toBeLessThan(2_500);
  });

  it('terminates unresolved hanging promises within the CPU cap', async () => {
    const res = await runQueryScript('return await new Promise(() => {});', {
      monographDbPath: monographDb,
      timeoutMs: 300,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/timed out|timeout|cpu/i);
  });

  it('fails closed on huge output exceeding 4 KB cap', async () => {
    const res = await runQueryScript("return 'x'.repeat(5000);", opts());
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/4096|4\s*KB|output/i);
  });

  it('fails closed on excessive helper call count', async () => {
    const res = await runQueryScript(
      `
      let n = 0;
      for (let i = 0; i < 100; i++) {
        n += monograph.search('probe', { limit: 1 }).length;
      }
      return n;
      `,
      opts(),
    );
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/limit|helper|calls/i);
  });

  it('fails closed on oversized script input', async () => {
    const res = await runQueryScript(`return '${'a'.repeat(20_000)}';`, opts());
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/script|size|length|exceeds/i);
  });

  // Leaked host-realm errors expose the host `Function`; each script reports
  // LEAKED only if that Function can still compile code.
  const PWN = `try { return e.constructor.constructor('return "LEAK" + "ED"')(); } catch { return 'blocked'; }`;

  it('blocks host-Function leakage through a rejected dynamic import', async () => {
    const res = await runQueryScript(
      `try { await import('node:fs'); } catch (e) { ${PWN} } return 'no error';`,
      opts(),
    );
    expect(res.data ?? res.error).not.toBe('LEAKED');
  });

  it('blocks host-Function leakage through a stack-overflowing helper call', async () => {
    const res = await runQueryScript(
      `let got = 'none';
       const dive = () => {
         try { dive(); } catch {}
         if (got === 'LEAKED') return;
         try { searchKg('x'); } catch (e) {
           try { got = e.constructor.constructor('return "LEAK" + "ED"')(); } catch {}
         }
       };
       dive();
       return got;`,
      { monographDbPath: monographDb, memoryDbPath: null, globalBrainDbPath: null },
    );
    expect(res.data ?? res.error).not.toBe('LEAKED');
  });

  it('cannot allocate off-heap memory outside the heap cap', async () => {
    const res = await runQueryScript(
      `return ['ArrayBuffer', 'SharedArrayBuffer', 'Uint8Array', 'Float64Array', 'DataView', 'WebAssembly']
         .filter((n) => typeof globalThis[n] !== 'undefined');`,
      opts(),
    );
    expect(res.data, res.error).toEqual([]);
  });

  it('contains a V8 fatal error without taking down the server process', async () => {
    const res = await runQueryScript("return 'x'.repeat(5e8).split('');", {
      monographDbPath: monographDb,
    });
    expect(res.ok).toBe(false);
  });

  it('caps the size of thrown error messages', async () => {
    const res = await runQueryScript("throw new Error('x'.repeat(100000));", opts());
    expect(res.ok).toBe(false);
    expect(Buffer.byteLength(res.error ?? '', 'utf8')).toBeLessThanOrEqual(4096);
  });
});
