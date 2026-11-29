import { viaAlias as renamed } from './impl.js';

export function callThroughAlias(): number {
  return renamed();
}
