/**
 * A literal, index-using key prefix match: no LIKE, so `%`, `_` and `\` mean
 * themselves.
 *
 * @module v1/memory/key-prefix
 */

/** Above every key that can follow a prefix, so the range uses the index. */
const KEY_RANGE_END = String.fromCodePoint(0x10ffff);

/** SQL condition on `column`. Takes the parameters of `keyPrefixParams`. */
export const keyPrefixSql = (column: string): string =>
  `${column} >= ? AND ${column} < ? AND substr(${column}, 1, length(?)) = ?`;

export const keyPrefixParams = (prefix: string): string[] => [
  prefix,
  prefix + KEY_RANGE_END,
  prefix,
  prefix,
];
