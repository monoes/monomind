import { vi } from 'vitest';
import { getParser, isSupportedExtension, parseFile } from '../../src/parsers/loader.js';

describe('isSupportedExtension', () => {
  it('recognises .ts', () => expect(isSupportedExtension('.ts')).toBe(true));
  it('recognises .py', () => expect(isSupportedExtension('.py')).toBe(true));
  it('rejects .css', () => expect(isSupportedExtension('.css')).toBe(false));
});

describe('getParser', () => {
  it('returns a parser for TypeScript', async () => {
    const parser = await getParser('.ts');
    expect(parser).toBeDefined();
  });
});

describe('parseFile tree cleanup', () => {
  const sampleTs = Array.from(
    { length: 40 },
    (_, i) =>
      `export function fn_${i}(a: number, b: string): string {\n  const x = a + ${i};\n  return b + String(x);\n}\n`,
  ).join('\n');

  it('frees the parsed tree via tree.delete() after extraction', async () => {
    const entry = await getParser('.ts');
    expect(entry).not.toBeNull();
    const origParse = entry!.parser.parse.bind(entry!.parser);
    let deleteCalls = 0;
    const parseSpy = vi.spyOn(entry!.parser, 'parse').mockImplementation((...args) => {
      const tree = origParse(...args);
      if (tree) {
        const origDelete = tree.delete.bind(tree);
        tree.delete = () => {
          deleteCalls++;
          return origDelete();
        };
      }
      return tree;
    });

    try {
      const result = await parseFile('/repo/sample.ts', sampleTs, 'sample.ts');
      expect(result.nodes.length).toBeGreaterThan(40);
      expect(result.parseErrors).toEqual([]);
      expect(deleteCalls).toBe(1);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('frees the parsed tree even when extraction throws', async () => {
    const entry = await getParser('.ts');
    expect(entry).not.toBeNull();
    const origParse = entry!.parser.parse.bind(entry!.parser);
    let deleteCalls = 0;
    const parseSpy = vi.spyOn(entry!.parser, 'parse').mockImplementation((...args) => {
      const tree = origParse(...args);
      if (!tree) return null;
      const origDelete = tree.delete.bind(tree);
      return new Proxy(tree, {
        get(target, prop, receiver) {
          if (prop === 'rootNode') throw new Error('boom during extraction');
          if (prop === 'delete') {
            return () => {
              deleteCalls++;
              return origDelete();
            };
          }
          const val = Reflect.get(target, prop, receiver);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    });

    try {
      const result = await parseFile('/repo/throws.ts', sampleTs, 'throws.ts');
      expect(result.nodes).toEqual([]);
      expect(result.parseErrors.length).toBe(1);
      expect(deleteCalls).toBe(1);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('tolerates a parsed tree that has no delete method (native-style tree)', async () => {
    const entry = await getParser('.ts');
    expect(entry).not.toBeNull();
    const origParse = entry!.parser.parse.bind(entry!.parser);
    let rawTree: ReturnType<typeof origParse> = null;
    const parseSpy = vi.spyOn(entry!.parser, 'parse').mockImplementation((...args) => {
      rawTree = origParse(...args);
      if (!rawTree) return null;
      return new Proxy(rawTree, {
        get(target, prop, receiver) {
          if (prop === 'delete') return undefined;
          const val = Reflect.get(target, prop, receiver);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
    });

    try {
      const result = await parseFile('/repo/native-like.ts', sampleTs, 'native-like.ts');
      expect(result.nodes.length).toBeGreaterThan(40);
      expect(result.parseErrors).toEqual([]);
    } finally {
      parseSpy.mockRestore();
      rawTree?.delete();
    }
  });

  it('keeps WASM external memory flat and output identical across 400 parsed files', async () => {
    // Warm up parser and wasm runtime before measuring baseline.
    const baseline = await parseFile('/repo/warmup.ts', sampleTs, 'warmup.ts');
    expect(baseline.nodes.length).toBeGreaterThan(40);

    const beforeExternal = process.memoryUsage().external;
    for (let i = 0; i < 400; i++) {
      const res = await parseFile('/repo/warmup.ts', sampleTs, 'warmup.ts');
      if (i === 0 || i === 399) {
        expect(res).toEqual(baseline);
      }
    }
    const deltaMB = (process.memoryUsage().external - beforeExternal) / (1024 * 1024);
    // Without tree.delete(), 400 parses of a ~160-line TS file leaks ~50+ MB of WASM memory.
    expect(deltaMB).toBeLessThan(15);
  });
});
