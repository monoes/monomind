/**
 * Doctor: does the monomind MCP server registered for this project run the
 * same release as this CLI? Both write the same stores. Reports nothing when
 * they match or the entry floats (`latest`).
 */

import { join } from 'node:path';
import { VERSION } from '../index.js';
import { compareReleases } from '../init/helper-version.js';
import { pinnedVersion, repinMcpConfig, repinRefusal } from '../init/mcp-pin.js';
import type { HealthCheck } from './doctor-env-checks.js';
import { claudeConfigScopes, type McpSource, readMcpConfigFile } from './doctor-project-checks.js';

const NAME = 'MCP Pin';

function sources(cwd: string): Array<McpSource & { projectFile?: boolean }> {
  const { local, user } = claudeConfigScopes();
  let project: McpSource | undefined;
  try {
    project = readMcpConfigFile(join(cwd, '.mcp.json'));
  } catch {
    // Not JSON: the MCP Servers check reports on configuration problems.
  }
  return [local, project && { ...project, projectFile: true }, user].filter(
    (s): s is McpSource & { projectFile?: boolean } => !!s,
  );
}

export async function checkMcpPins(cwd: string = process.cwd()): Promise<HealthCheck[]> {
  const checks: HealthCheck[] = [];
  for (const source of sources(cwd)) {
    const entry = source.servers.monomind;
    const pin = pinnedVersion(entry);
    if (!pin || pin === VERSION) continue;
    const newer = compareReleases(pin, VERSION) > 0;
    const why = source.projectFile ? repinRefusal(cwd, entry) : undefined;
    const auto = source.projectFile && !why;
    checks.push({
      name: NAME,
      status: 'warn',
      message:
        `monomind MCP server in ${source.label} is pinned to ${pin}, but this CLI is ${VERSION}: ` +
        `the server and the CLI write the same stores${why ? ` (not rewritten: ${why})` : ''}`,
      fix: newer
        ? 'Update this install: npm install -g monomind@latest'
        : auto
          ? 'monomind doctor --fix  (or monomind init upgrade)'
          : (source.fix ?? `Pin ${VERSION} in ${source.label}`),
      fixSafety: auto ? 'auto' : 'manual',
      keepOnFreshInstall: true,
    });
  }
  // The rewritable one first: `--fix` acts on the project file.
  return checks.sort((a, b) => Number(b.fixSafety === 'auto') - Number(a.fixSafety === 'auto'));
}

/** `doctor --fix`: move the generated project pin. Null when nothing may move. */
export function fixMcpPin(cwd: string): true | null {
  return repinMcpConfig(cwd).status === 'repinned' ? true : null;
}

export const mcpPinCurrent = (): HealthCheck => ({
  name: NAME,
  status: 'pass',
  message: `.mcp.json now runs monomind ${VERSION}`,
});
