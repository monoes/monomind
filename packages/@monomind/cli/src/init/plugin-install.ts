/**
 * Claude Code plugin install commands printed by `monomind init --as-plugin`.
 */

export const PLUGIN_MARKETPLACE_URL =
  'https://raw.githubusercontent.com/monoes/monomind/main/plugins/.claude-plugin/marketplace.json';

export const PLUGIN_INSTALL_SPEC = 'mastermind@monomind';

/** Shell commands to register the Monomind marketplace and install the mastermind plugin. */
export function pluginInstallCommands(): string[] {
  return [
    `claude plugin marketplace add ${PLUGIN_MARKETPLACE_URL}`,
    `claude plugin install ${PLUGIN_INSTALL_SPEC}`,
  ];
}
