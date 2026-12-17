/**
 * Protobuf wire-format reader, just enough for SCIP (#891). No dependency: the
 * index only uses varints, length-delimited fields and the odd fixed-width
 * field, and reading it by hand keeps the package free of a protobuf runtime.
 */

export class ScipDecodeError extends Error {
  constructor(message: string) {
    super(`Invalid SCIP index: ${message}`);
    this.name = 'ScipDecodeError';
  }
}

/** Wire types of the protobuf encoding. */
export const WIRE = { varint: 0, fixed64: 1, bytes: 2, fixed32: 5 } as const;

export interface Field {
  /** The field number from the .proto file. */
  num: number;
  wire: number;
  /** Set for `varint` fields: the low 32 bits as a signed integer. */
  value: number;
  /** Set for `bytes` fields: the payload (a view, not a copy). */
  bytes: Uint8Array;
}

const EMPTY = new Uint8Array(0);

/**
 * Walks the fields of one message in `buf[start, end)`.
 * Throws `ScipDecodeError` on truncation or a wire type SCIP does not use.
 */
export class Reader {
  pos: number;
  readonly end: number;

  constructor(
    readonly buf: Uint8Array,
    start = 0,
    end = buf.length,
  ) {
    this.pos = start;
    this.end = end;
  }

  get done(): boolean {
    return this.pos >= this.end;
  }

  /** A varint as a number; only the low 32 bits are kept, as for `int32`. */
  private varint(): number {
    let low = 0;
    let shift = 0;
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.end) throw new ScipDecodeError('truncated varint');
      const byte = this.buf[this.pos++]!;
      if (shift < 32) low |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return low | 0;
      shift += 7;
    }
    throw new ScipDecodeError('varint longer than 10 bytes');
  }

  /** A length prefix: a non-negative number that fits in what is left. */
  private length(): number {
    let n = 0;
    let scale = 1;
    for (let i = 0; i < 10; i++) {
      if (this.pos >= this.end) throw new ScipDecodeError('truncated length');
      const byte = this.buf[this.pos++]!;
      n += (byte & 0x7f) * scale;
      if ((byte & 0x80) === 0) {
        if (n > this.end - this.pos) throw new ScipDecodeError('field longer than its message');
        return n;
      }
      scale *= 128;
    }
    throw new ScipDecodeError('length longer than 10 bytes');
  }

  next(): Field {
    const tag = this.varint() >>> 0;
    const num = tag >>> 3;
    const wire = tag & 7;
    if (num === 0) throw new ScipDecodeError('field number 0');
    switch (wire) {
      case WIRE.varint:
        return { num, wire, value: this.varint(), bytes: EMPTY };
      case WIRE.bytes: {
        const n = this.length();
        const bytes = this.buf.subarray(this.pos, this.pos + n);
        this.pos += n;
        return { num, wire, value: 0, bytes };
      }
      case WIRE.fixed64:
      case WIRE.fixed32: {
        const n = wire === WIRE.fixed64 ? 8 : 4;
        if (this.pos + n > this.end) throw new ScipDecodeError('truncated fixed-width field');
        this.pos += n;
        return { num, wire, value: 0, bytes: EMPTY };
      }
      default:
        throw new ScipDecodeError(`unsupported wire type ${wire}`);
    }
  }

  /** The `int32`s a repeated field holds, packed (one `bytes` field) or not (one varint each). */
  static ints(field: Field, into: number[]): void {
    if (field.wire === WIRE.varint) {
      into.push(field.value);
      return;
    }
    if (field.wire !== WIRE.bytes)
      throw new ScipDecodeError('a repeated int32 of another wire type');
    const inner = new Reader(field.bytes);
    while (!inner.done) into.push(inner.varint());
  }
}

const decoder = new TextDecoder('utf-8');

/** A `string` field's text. Invalid UTF-8 becomes U+FFFD rather than an error. */
export function text(field: Field): string {
  return decoder.decode(field.bytes);
}
