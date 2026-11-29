import * as impl from './impl.js';

export function callThroughNamespace(): number {
  return impl.viaNamespace();
}
