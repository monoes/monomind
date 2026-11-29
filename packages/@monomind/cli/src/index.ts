/**
 * CLI Main Entry Point
 * Modernized CLI for Monomind
 *
 * github.com/monoes/monomind
 */

import { CLI } from './cli-app.js';

// `class CLI`, `VERSION` and their helpers live in cli-app.ts, which
// bin/cli.js imports directly to skip the re-exports below.
export * from './cli-app.js';

// =============================================================================
// Module Exports
// =============================================================================
export * from './index-exports.js';

// Default export
export default CLI;
