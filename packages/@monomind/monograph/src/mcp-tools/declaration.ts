import { isTestPath } from '../health/hotspot-utils.js';

/** Whether a route or tool declared in `filePath` belongs to test code. */
export function isTestDeclaration(filePath: unknown): boolean {
  // With a leading slash, a `tests/` directory at the repository root counts too.
  return typeof filePath === 'string' && isTestPath(`/${filePath}`);
}
