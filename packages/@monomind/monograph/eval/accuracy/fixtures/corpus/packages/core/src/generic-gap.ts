import { viaDynamic, viaNamespace } from './impl.js';

// The `<` below must not swallow the calls up to the next `>(` (kept on purpose).
export function afterComparison(n: number) {
  if (n < 1) return;
  viaNamespace(); viaDynamic(); const f = () => (1);
  return f;
}

// Never called: an edge to it means the comparison above was read as `n<..>(`.
export function n(): void {}
