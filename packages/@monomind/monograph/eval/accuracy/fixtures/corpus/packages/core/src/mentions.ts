import { viaNamespace } from './impl.js';

// remember to call viaNamespace() later
export function describeNamespace(): string {
  const hint = 'viaNamespace()';
  return hint + typeof viaNamespace;
}
