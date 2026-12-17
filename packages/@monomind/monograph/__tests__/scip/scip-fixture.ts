/**
 * A protobuf writer for the few SCIP messages the import reads, so the tests
 * make their own index files instead of keeping a binary one. Field numbers as
 * in scip.proto.
 */

const bytesOf = (parts: number[][]): Uint8Array => Uint8Array.from(parts.flat());

function varint(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  while (v > 0x7f) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return out;
}

const tag = (num: number, wire: number): number[] => varint((num << 3) | wire);
const lenField = (num: number, payload: ArrayLike<number>): number[] => [
  ...tag(num, 2),
  ...varint(payload.length),
  ...Array.from(payload),
];
const strField = (num: number, s: string): number[] => lenField(num, Buffer.from(s, 'utf8'));
const intField = (num: number, v: number): number[] => [...tag(num, 0), ...varint(v)];

export const Role = { definition: 0x1, import: 0x2, readAccess: 0x8 } as const;

export interface FixtureOccurrence {
  /** [line, startChar, endChar] or [startLine, startChar, endLine, endChar] */
  range: number[];
  symbol: string;
  roles?: number;
  /** Write the range as unpacked varints (proto2 style) instead of one packed field. */
  unpacked?: boolean;
  /** Write the range as the typed single-line message (field 8) instead of field 1. */
  typed?: boolean;
}

export interface FixtureDocument {
  path: string;
  language?: string;
  occurrences: FixtureOccurrence[];
}

function occurrence(o: FixtureOccurrence): number[] {
  let range: number[];
  if (o.typed) {
    range = lenField(
      8,
      bytesOf([intField(1, o.range[0]!), intField(2, o.range[1]!), intField(3, o.range[2]!)]),
    );
  } else if (o.unpacked) {
    range = o.range.flatMap((n) => intField(1, n));
  } else {
    range = lenField(1, bytesOf([o.range.flatMap((n) => varint(n))]));
  }
  return [
    ...range,
    ...strField(2, o.symbol),
    ...(o.roles ? intField(3, o.roles) : []),
    // fields the import skips: syntax_kind and an enclosing_range
    ...intField(5, 6),
    ...lenField(7, bytesOf([o.range.flatMap((n) => varint(n))])),
  ];
}

export function scipIndex(
  documents: FixtureDocument[],
  tool = { name: 'scip-fixture', version: '1.2.3' },
): Uint8Array {
  const metadata = [
    ...intField(1, 0),
    ...lenField(2, bytesOf([strField(1, tool.name), strField(2, tool.version)])),
    ...strField(3, 'file:///work/project'),
    ...intField(4, 1),
  ];
  const docs = documents.map((d) =>
    lenField(
      2,
      bytesOf([
        strField(1, d.path),
        ...d.occurrences.map((o) => lenField(2, occurrence(o))),
        // a SymbolInformation the import skips
        lenField(3, bytesOf([strField(1, 'ignored'), strField(6, 'x')])),
        strField(4, d.language ?? 'typescript'),
      ]),
    ),
  );
  return bytesOf([
    lenField(1, bytesOf([metadata])),
    ...docs,
    // an external symbol, field 3 of the index
    lenField(3, bytesOf([strField(1, 'npm other 1.0.0 x/y.')])),
  ]);
}

/** scip-typescript style symbols. */
export const sym = {
  box: 'scip-typescript npm fixture 1.0.0 src/`a.ts`/Box#',
  open: 'scip-typescript npm fixture 1.0.0 src/`a.ts`/Box#open().',
  ctor: 'scip-typescript npm fixture 1.0.0 src/`a.ts`/Box#`<constructor>`().',
  helper: 'scip-typescript npm fixture 1.0.0 src/`a.ts`/helper().',
  arrow: 'scip-typescript npm fixture 1.0.0 src/`a.ts`/arrow.',
  run: 'scip-typescript npm fixture 1.0.0 src/`b.ts`/run().',
};
