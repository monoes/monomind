/**
 * Monograph MCP Tools — the tool lists importers register.
 *
 * All tool definitions live in ./monograph/ subdirectory; this file adds the
 * call coverage notice to them and keeps the public API of existing importers.
 */

import {
  allMonographTools as definedAll,
  monographTools as definedExposed,
} from './monograph/index.js';
import { withCallCoverageNotice } from './monograph-call-coverage.js';

export { preferSymbolHits } from './monograph/index.js';

export const allMonographTools = definedAll.map(withCallCoverageNotice);
export const monographTools = definedExposed.map(withCallCoverageNotice);
