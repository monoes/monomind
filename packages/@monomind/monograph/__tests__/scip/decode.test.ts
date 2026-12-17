/** The hand-written SCIP reader (#891): ranges in every encoding, skipped fields, and broken input. */
import { decodeDocuments, decodeMetadata, ROLE } from '../../src/scip/decode.js';
import { isLocalSymbol, symbolName } from '../../src/scip/symbol.js';
import { ScipDecodeError } from '../../src/scip/wire.js';
import { Role, scipIndex } from './scip-fixture.js';

describe('decodeDocuments', () => {
  const index = scipIndex([
    {
      path: 'src/x.ts',
      language: 'typescript',
      occurrences: [
        { range: [3, 4, 9], symbol: 's1', roles: Role.definition },
        { range: [5, 0, 7, 2], symbol: 's2', unpacked: true },
        { range: [300, 0, 5], symbol: 's3', roles: Role.import },
        { range: [8, 1, 4], symbol: 's4', typed: true },
      ],
    },
    { path: 'src/y.ts', occurrences: [] },
  ]);

  it('reads paths, languages, symbols, roles and lines', () => {
    const docs = [...decodeDocuments(index)];
    expect(docs.map((d) => [d.relativePath, d.language])).toEqual([
      ['src/x.ts', 'typescript'],
      ['src/y.ts', 'typescript'],
    ]);
    expect(docs[0]?.occurrences).toEqual([
      { line: 3, endLine: 3, symbol: 's1', roles: ROLE.definition },
      { line: 5, endLine: 7, symbol: 's2', roles: 0 },
      { line: 300, endLine: 300, symbol: 's3', roles: ROLE.import },
      { line: 8, endLine: 8, symbol: 's4', roles: 0 },
    ]);
  });

  it('reads the tool and the project root', () => {
    expect(decodeMetadata(index)).toEqual({
      toolName: 'scip-fixture',
      toolVersion: '1.2.3',
      projectRoot: 'file:///work/project',
    });
    expect(decodeMetadata(new Uint8Array(0)).toolName).toBe('');
  });

  it('reads an empty index as no documents', () => {
    expect([...decodeDocuments(new Uint8Array(0))]).toEqual([]);
  });

  it.each([
    ['a length that runs past the end', Uint8Array.of(0x12, 0x40, 1, 2)],
    ['a varint that never ends', Uint8Array.of(0x12, 0xff, 0xff, 0xff)],
    ['field number zero', Uint8Array.of(0x00, 0x01)],
    ['an unsupported wire type', Uint8Array.of(0x13)],
    ['a truncated fixed64 field', Uint8Array.of(0x19, 1, 2)],
  ])('rejects %s', (_name, bytes) => {
    expect(() => [...decodeDocuments(bytes)]).toThrow(ScipDecodeError);
  });

  it('rejects an occurrence whose range has the wrong size', () => {
    const bad = scipIndex([{ path: 'a.ts', occurrences: [{ range: [1, 2], symbol: 's' }] }]);
    expect(() => [...decodeDocuments(bad)]).toThrow(/range of 2 numbers/);
  });
});

describe('symbolName', () => {
  it.each([
    ['scip-typescript npm p 1.0.0 src/`a.ts`/Box#', { name: 'Box', kind: 'type', owner: 'a.ts' }],
    ['scip-typescript npm p 1.0.0 src/`a.ts`/Box#open().', { name: 'open', kind: 'method', owner: 'Box' }],
    ['scip-typescript npm p 1.0.0 src/`a.ts`/Box#`<constructor>`().', { name: '<constructor>', kind: 'method', owner: 'Box' }],
    ['scip-typescript npm p 1.0.0 src/`a.ts`/arrow.', { name: 'arrow', kind: 'term', owner: 'a.ts' }],
    ['scip-python python pkg 1.0 pkg/mod/f().', { name: 'f', kind: 'method', owner: 'mod' }],
    ['scip-typescript npm p 1.0.0 `we``ird`.', { name: 'we`ird', kind: 'term' }],
    ['scip-java maven g 1 a/B#m(+1).', { name: 'm', kind: 'method', owner: 'B' }],
  ])('%s', (symbol, expected) => {
    expect(symbolName(symbol)).toEqual(expected);
  });

  it('returns null for locals and for text that is not a symbol', () => {
    expect(isLocalSymbol('local 12')).toBe(true);
    expect(symbolName('local 12')).toBeNull();
    expect(symbolName('nonsense')).toBeNull();
    expect(symbolName('a b c d ???')).toBeNull();
  });
});
