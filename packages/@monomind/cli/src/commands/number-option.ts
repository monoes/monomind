/**
 * `validate` for numeric options. The parser leaves text as it is, so
 * `--min-score abc` used to run as NaN, and a bare `--limit` as `true`.
 */

const asNumber = (value: unknown): number =>
  typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')
    ? Number(value)
    : Number.NaN;

const given = (value: unknown): string => (value === true ? 'no value' : `"${String(value)}"`);

export const numberValue =
  (name: string) =>
  (value: unknown): true | string =>
    Number.isFinite(asNumber(value)) ||
    `Invalid value for --${name}: ${given(value)}. It must be a number`;

export const countValue =
  (name: string) =>
  (value: unknown): true | string => {
    const n = asNumber(value);
    return (
      (Number.isInteger(n) && n > 0) ||
      `Invalid value for --${name}: ${given(value)}. It must be a whole number above 0`
    );
  };
