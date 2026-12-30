/**
 * Init upgrade subcommand — update helpers without losing user data
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { formatKeptFiles } from '../init/file-guard.js';
import { executeUpgrade, executeUpgradeWithMissing, findMonomindProjects } from '../init/index.js';
import { formatIndexSummary } from '../init/project-indexes.js';
import { output } from '../output.js';
import type { Command, CommandContext, CommandResult } from '../types.js';
import { type DashboardPoster, dashboardPoster } from '../utils/dashboard-endpoint.js';
import { monomindDir } from '../utils/setup-dir.mjs';
import { staleRuntimeNotice, staleRuntimes } from '../utils/stale-runtimes.js';

/** Updated asset files listed without --verbose. */
const LISTED_ASSETS = 40;

export const upgradeCommand: Command = {
  name: 'upgrade',
  description:
    "Update the statusline and helpers, refresh monomind's blocks in CLAUDE.md and .monomind/CAPABILITIES.md, " +
    'move the monomind version pinned in .mcp.json, and add the monomind permissions.allow and permissions.deny ' +
    'rules .claude/settings.json lacks (yours are kept; backup in .monomind/backups/)',
  options: [
    {
      name: 'verbose',
      short: 'v',
      description: 'Show detailed output',
      type: 'boolean',
      default: false,
    },
    {
      name: 'add-missing',
      short: 'a',
      description:
        'Add new skills, agents, and commands that are missing, and update installed ones you have not edited',
      type: 'boolean',
      default: false,
    },
    {
      name: 'settings',
      short: 's',
      description:
        'Merge new settings (hooks) into existing settings.json; also removes the Agent Teams flag an earlier init wrote (backup kept as settings.json.bak-agent-teams)',
      type: 'boolean',
      default: false,
    },
    {
      name: 'all',
      description:
        'Upgrade all known monomind projects on this machine (scans ~/Desktop, ~/projects, etc.)',
      type: 'boolean',
      default: false,
    },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    const addMissing = (ctx.flags['add-missing'] || ctx.flags.addMissing) as boolean;
    const upgradeSettings = ctx.flags.settings as boolean;
    const upgradeAll = ctx.flags.all as boolean;

    if (upgradeAll) {
      output.writeln();
      output.writeln(output.bold('Upgrading all monomind projects'));
      output.writeln(
        output.dim('Scanning ~/Desktop, ~/projects, ~/code… (this may take a moment)'),
      );
      output.writeln();
      const projects = findMonomindProjects();
      if (projects.length === 0) {
        output.printInfo(
          'No monomind projects found. Install monomind in a project first: npx monomind init',
        );
        return { success: true, exitCode: 0 };
      }
      output.printInfo(`Found ${projects.length} project(s). Upgrading…`);
      output.writeln();
      let succeeded = 0;
      let failed = 0;
      let codexHooksChanged = false;

      // Try to read control URL for dashboard progress events (best-effort)
      let controlUrl = 'http://localhost:4242';
      try {
        const ctrlPath = path.join(monomindDir(process.cwd()), 'control.json');
        if (fs.existsSync(ctrlPath) && fs.statSync(ctrlPath).size <= 4096) {
          const ctrlCfg = JSON.parse(fs.readFileSync(ctrlPath, 'utf-8'));
          // The sender below uses a loopback address only.
          if (typeof ctrlCfg.url === 'string') controlUrl = ctrlCfg.url;
        }
      } catch {}
      // Progress names project directories: it goes only to a server that
      // proved it is the dashboard paired with this project.
      let dashboard: DashboardPoster | undefined;

      const emitUpgradeProgress = async (
        projDir: string,
        status: 'success' | 'failed',
        current: number,
        total: number,
      ): Promise<void> => {
        try {
          dashboard ??= dashboardPoster([monomindDir(process.cwd())], controlUrl);
          const payload = JSON.stringify({
            type: 'upgrade:progress',
            project: projDir,
            status,
            current,
            total,
            ts: Date.now(),
          });
          await dashboard.post('/api/mastermind/event', payload, {
            signal: AbortSignal.timeout(1000),
          });
        } catch {}
      };

      for (const projDir of projects) {
        const projIdx = projects.indexOf(projDir) + 1;
        const spinner = output.createSpinner({
          text: `[${projIdx}/${projects.length}] ${projDir}`,
        });
        spinner.start();
        try {
          const res = addMissing
            ? await executeUpgradeWithMissing(projDir, upgradeSettings)
            : await executeUpgrade(projDir, upgradeSettings);
          if (res.success) {
            spinner.succeed(`${projDir} (${res.updated.length} updated)`);
            succeeded++;
            if (res.codexHooksChanged) codexHooksChanged = true;
            emitUpgradeProgress(projDir, 'success', projIdx, projects.length);
          } else {
            spinner.fail(`${projDir} — ${res.errors[0] || 'unknown error'}`);
            failed++;
            emitUpgradeProgress(projDir, 'failed', projIdx, projects.length);
          }
        } catch (e: unknown) {
          spinner.fail(`${projDir} — ${e instanceof Error ? e.message : String(e)}`);
          failed++;
          emitUpgradeProgress(projDir, 'failed', projIdx, projects.length);
        }
      }
      output.writeln();
      output.printInfo(
        `Done: ${succeeded} upgraded, ${failed} failed out of ${projects.length} projects.`,
      );
      if (codexHooksChanged) {
        output.printInfo(
          `Codex hooks changed: open Codex, run ${output.highlight('/hooks')}, review and trust the monomind hooks`,
        );
      }
      for (const stale of staleRuntimes()) {
        output.printWarning(`Downloaded runtime out of date: ${staleRuntimeNotice(stale)}`);
      }
      return { success: failed === 0, exitCode: failed > 0 ? 1 : 0 };
    }

    output.writeln();
    output.writeln(output.bold('Upgrading MonoMind'));
    if (addMissing && upgradeSettings) {
      output.writeln(
        output.dim(
          'Updates helpers and settings, adds missing skills/agents/commands and updates unedited ones',
        ),
      );
    } else if (addMissing) {
      output.writeln(
        output.dim(
          'Updates helpers, adds missing skills/agents/commands and updates unedited ones',
        ),
      );
    } else if (upgradeSettings) {
      output.writeln(output.dim('Updates helpers and merges new settings (hooks)'));
    } else {
      output.writeln(output.dim('Updates helpers while preserving your existing data'));
    }
    output.writeln();

    const spinnerText = upgradeSettings
      ? 'Upgrading helpers and settings...'
      : addMissing
        ? 'Upgrading and adding missing assets...'
        : 'Upgrading...';
    const spinner = output.createSpinner({ text: spinnerText });
    spinner.start();

    try {
      const result = addMissing
        ? await executeUpgradeWithMissing(ctx.cwd, upgradeSettings)
        : await executeUpgrade(ctx.cwd, upgradeSettings);

      if (!result.success) {
        spinner.fail('Upgrade failed');
        for (const error of result.errors) {
          output.printError(error);
        }
        return { success: false, exitCode: 1 };
      }

      spinner.succeed('Upgrade complete!');
      const indexLine = formatIndexSummary(result.indexes);
      if (indexLine) output.printInfo(indexLine);
      output.writeln();

      if (result.updated.length > 0) {
        output.printBox(result.updated.map((f) => `✓ ${f}`).join('\n'), 'Updated (latest version)');
        output.writeln();
      }

      if (result.created.length > 0) {
        output.printBox(result.created.map((f) => `+ ${f}`).join('\n'), 'Created (new files)');
        output.writeln();
      }

      if (result.preserved.length > 0 && ctx.flags.verbose) {
        output.printBox(
          result.preserved.map((f) => `• ${f}`).join('\n'),
          'Preserved (existing data kept)',
        );
        output.writeln();
      } else if (result.preserved.length > 0) {
        output.printInfo(`Preserved ${result.preserved.length} existing data files`);
        output.writeln();
      }

      if (result.addedSkills && result.addedSkills.length > 0) {
        output.printBox(
          result.addedSkills.map((s) => `+ ${s}`).join('\n'),
          `Added Skills (${result.addedSkills.length} new)`,
        );
        output.writeln();
      }

      if (result.addedAgents && result.addedAgents.length > 0) {
        output.printBox(
          result.addedAgents.map((a) => `+ ${a}`).join('\n'),
          `Added Agents (${result.addedAgents.length} new)`,
        );
        output.writeln();
      }

      if (result.addedCommands && result.addedCommands.length > 0) {
        output.printBox(
          result.addedCommands.map((c) => `+ ${c}`).join('\n'),
          `Added Commands (${result.addedCommands.length} new)`,
        );
        output.writeln();
      }

      if (result.refreshedAssets?.length) {
        const all = result.refreshedAssets;
        const shown = ctx.flags.verbose ? all : all.slice(0, LISTED_ASSETS);
        const more = all.length - shown.length;
        output.printBox(
          [
            ...shown.map((f) => `✓ ${f}`),
            ...(more ? [`… and ${more} more (--verbose lists all)`] : []),
          ].join('\n'),
          `Updated skills, agents and commands (${all.length})`,
        );
        output.writeln();
      }
      if (result.keptAssets?.length) {
        output.printWarning(
          [
            `Kept ${result.keptAssets.length} skill, agent or command file(s) that differ from this release; the new version of each is beside it as <file>.monomind-new:`,
            ...result.keptAssets.map((k) => `  ${k.path}: ${k.why}`),
          ].join('\n'),
        );
      }

      const keptFiles = formatKeptFiles(result.kept);
      if (keptFiles) output.printWarning(keptFiles);
      for (const warning of result.warnings ?? []) output.printWarning(warning);

      if (result.keptAgents && result.keptAgents.length > 0) {
        output.printWarning(
          `Kept ${result.keptAgents.length} agent file(s) that differ from the bundled version (edited locally or from an older release); their metadata was not refreshed: ${result.keptAgents.join(', ')}${addMissing ? '' : '. `init upgrade --add-missing` updates the ones you have not edited.'}`,
        );
        output.writeln();
      }

      if (result.settingsUpdated && result.settingsUpdated.length > 0) {
        output.printBox(result.settingsUpdated.map((s) => `+ ${s}`).join('\n'), 'Settings Updated');
        output.writeln();
      }

      if ([...result.updated, ...result.created].includes('.claude/helpers/statusline.cjs')) {
        output.printSuccess('Your statusline helper has been updated to the latest version');
      }
      output.printInfo('Existing metrics and learning data were preserved');

      if (upgradeSettings && result.settingsUpdated && result.settingsUpdated.length > 0) {
        output.printSuccess('Settings.json updated');
      }

      if (result.codexHooksChanged) {
        output.printInfo(
          `Codex hooks changed: open Codex, run ${output.highlight('/hooks')}, review and trust the monomind hooks`,
        );
      }

      if (addMissing) {
        const updated = result.refreshedAssets?.length ?? 0;
        const totalAdded =
          (result.addedSkills?.length || 0) +
          (result.addedAgents?.length || 0) +
          (result.addedCommands?.length || 0);
        if (totalAdded > 0) {
          output.printSuccess(`Added ${totalAdded} missing assets to your project`);
        }
        if (updated > 0) {
          output.printSuccess(`Updated ${updated} skill, agent and command file(s)`);
        }
        if (totalAdded + updated + (result.keptAssets?.length ?? 0) === 0) {
          output.printInfo('All skills, agents, and commands are already up to date');
        }
      }

      // A release that moved a downloaded runtime's pin: the old copy is not used.
      for (const stale of staleRuntimes()) {
        output.printWarning(`Downloaded runtime out of date: ${staleRuntimeNotice(stale)}`);
      }

      if (ctx.flags.format === 'json') {
        output.printJson(result);
      }

      return { success: true, data: result };
    } catch (error) {
      spinner.fail('Upgrade failed');
      output.printError(
        `Failed to upgrade: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { success: false, exitCode: 1 };
    }
  },
};
