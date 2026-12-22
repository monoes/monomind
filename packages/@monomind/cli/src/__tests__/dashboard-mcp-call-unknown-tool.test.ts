/**
 * POST /api/mcp/call must answer an error for a tool it does not run. The route
 * loads monograph relative to the dist layout, so it cannot be imported from
 * src/; like tests/ui/mcp-call-shell-injection, this reads the shipped source.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const src = readFileSync(new URL('../ui/server-routes-mcp-call.mjs', import.meta.url), 'utf-8');

describe('dashboard MCP call', () => {
  it('reports an unimplemented tool as an error, not as content', () => {
    expect(src).toMatch(/if \(!handled\) err\(`Tool "\$\{tool\}" not implemented/);
    expect(src).not.toMatch(/ok\(`[^`]*not implemented/);
  });
});
