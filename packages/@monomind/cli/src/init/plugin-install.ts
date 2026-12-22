/**
 * Claude Code plugin install commands printed by `monomind init --as-plugin`.
 */

/** A repository source: the catalog's relative plugin path does not resolve from a raw file URL. */
export const PLUGIN_MARKETPLACE_SOURCE = 'monoes/monomind';

export const PLUGIN_INSTALL_SPEC = 'mastermind@monomind';

/** Shell commands to register the Monomind marketplace and install the mastermind plugin. */
export function pluginInstallCommands(): string[] {
  return [
    `claude plugin marketplace add ${PLUGIN_MARKETPLACE_SOURCE} --sparse .claude-plugin plugins`,
    `claude plugin install ${PLUGIN_INSTALL_SPEC}`,
  ];
}
