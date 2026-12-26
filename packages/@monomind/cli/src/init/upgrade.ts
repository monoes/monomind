/**
 * Upgrade logic: executeUpgrade (`--add-missing` is upgrade-missing.ts).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { monomindNpx } from '../platform-adapters/renderers/mcp.js';
import { foldLegacySharedSkills } from '../platform-adapters/shared-surface.js';
import { monomindDir } from '../utils/setup-dir.mjs';
import { refreshBundledAgents } from './agent-refresh.js';
import { finalizeGuard, guardFor, pruneBackups } from './file-guard.js';
import { atomicWriteFile } from './fs-helpers.js';
import {
  newerHelpersVersion,
  olderInstallWarning,
  recordHelpersVersion,
} from './helper-version.js';
import { FORCE_SYNC_GENERATORS, helperFileMode } from './helpers-generator.js';
import { moveHookCommands } from './hook-command-move.js';
import { refreshInstructionBlocks, upgradeClaudeMd } from './instruction-owner.js';
import {
  keptPinWarning,
  repinMcpConfig,
  repinnedLabel,
  repinPlatformConfigs,
  repinPostCommitHooks,
} from './mcp-pin.js';
import { NODE_PATH_WARNING, recordNodePath } from './node-resolve.js';
import { retireRemovedFiles } from './retired-files.js';
import { generateSettings } from './settings-generator.js';
import { findSourceDir, findSourceHelpersDir, MAX_EXEC_FILE_BYTES } from './shared.js';
import { generateStatuslineScript } from './statusline-generator.js';
import type { InitOptions, InitResult } from './types.js';
import { DEFAULT_INIT_OPTIONS, detectPlatform } from './types.js';
import { editedAgentCheck } from './upgrade-assets.js';
import {
  addAllowRulesToSettings,
  indexProject,
  mergeSettingsForUpgrade,
  refreshLegacyGuardsInSettings,
  syncHelperTree,
  type UpgradeResult,
} from './upgrade-steps.js';
import { upgradeAgentsMd } from './write-agents.js';
import { repairAntigravityFiles } from './write-antigravity.js';
import { writeCapabilitiesDoc } from './write-capabilities.js';
import { repairOpencodeConfig } from './write-opencode.js';
import { keepUnmergedSettings, readSettingsObject, SETTINGS_TOO_LARGE } from './write-settings.js';

export type { UpgradeResult };

/**
 * Execute upgrade - updates helpers and creates missing metrics without losing data
 * This is safe for existing users who want the latest statusline fixes
 * @param targetDir - Target directory
 * @param upgradeSettings - If true, merge new settings into existing settings.json
 */
export async function executeUpgrade(
  targetDir: string,
  upgradeSettings = false,
): Promise<UpgradeResult> {
  const result: UpgradeResult = {
    success: true,
    updated: [],
    created: [],
    preserved: [],
    errors: [],
    settingsUpdated: [],
  };

  try {
    // Ensure required directories exist
    const dirs = [
      '.claude/helpers',
      '.monomind/metrics',
      '.monomind/security',
      '.monomind/learning',
    ];

    for (const dir of dirs) {
      const fullPath = path.join(targetDir, dir);
      if (!fs.existsSync(fullPath)) {
        fs.mkdirSync(fullPath, { recursive: true });
      }
    }

    // Shared InitOptions for every writer below that needs one (statusline
    // fallback, CLAUDE.md/CAPABILITIES.md refresh) — one options shape, not
    // an ad-hoc one per writer. `force: true` is what makes those writers'
    // own skip-if-exists gates refresh the file's managed block on upgrade
    // instead of no-op'ing.
    const upgradeOptions: InitOptions = {
      ...DEFAULT_INIT_OPTIONS,
      targetDir,
      force: true,
      // `force` refreshes managed blocks, but upgrade is not the user's
      // explicit --force: a block they edited is kept (file-guard.ts).
      preserveEdits: true,
      statusline: {
        ...DEFAULT_INIT_OPTIONS.statusline,
        refreshInterval: 5000,
      },
    };

    // One guard for the whole upgrade: helpers a user edited are kept, and
    // one without a recorded hash (an older install) is backed up first.
    const docsResult: InitResult = {
      success: true,
      platform: detectPlatform(),
      created: { directories: [], files: [] },
      updated: [],
      skipped: [],
      removed: [],
      errors: [],
      summary: { skillsCount: 0, commandsCount: 0, agentsCount: 0, hooksEnabled: 0 },
    };
    const guard = guardFor(targetDir, upgradeOptions, docsResult);

    // Retire single files older releases installed and this one removed
    // (#418); refresh the stale READMEs that named them.
    const sourceCommandsForRetire = findSourceDir('commands');
    retireRemovedFiles(
      targetDir,
      docsResult,
      sourceCommandsForRetire ? path.dirname(sourceCommandsForRetire) : null,
    );
    result.updated.push(...docsResult.removed, ...docsResult.updated);
    result.errors.push(...docsResult.errors);

    // 0. ALWAYS update critical helpers + subdirectories (force overwrite),
    // unless a newer release wrote the ones here.
    const sourceHelpersForUpgrade = findSourceHelpersDir();
    const newerHelpers = newerHelpersVersion(targetDir);
    if (newerHelpers) {
      guard.warnings.push(olderInstallWarning(newerHelpers));
    } else if (sourceHelpersForUpgrade) {
      syncHelperTree(
        sourceHelpersForUpgrade,
        path.join(targetDir, '.claude', 'helpers'),
        '.claude/helpers',
        result,
        guard,
      );
      // init also copies the helper tree into .gemini/helpers (writeHelpers),
      // and Antigravity's status bar runs .gemini/helpers/statusline.cjs. Give
      // that copy the same refresh, but only where init installed one.
      const geminiHelpersDir = path.join(targetDir, '.gemini', 'helpers');
      if (fs.existsSync(geminiHelpersDir)) {
        syncHelperTree(sourceHelpersForUpgrade, geminiHelpersDir, '.gemini/helpers', result, guard);
      }
    } else {
      // Source not found (npx with broken paths) — use generated fallbacks
      // for every force-synced helper that has one (see HELPER_FILES registry).
      const generatedCritical: Record<string, string> = Object.fromEntries(
        Object.entries(FORCE_SYNC_GENERATORS).map(([name, generate]) => [name, generate()]),
      );
      for (const [helperName, content] of Object.entries(generatedCritical)) {
        const targetPath = path.join(targetDir, '.claude', 'helpers', helperName);
        const written = fs.existsSync(targetPath) ? result.updated : result.created;
        // Atomic write (the guard writes via a PID-suffixed rename) so a
        // partial hook-handler.cjs cannot ship if init is interrupted.
        if (guard.write(targetPath, content, helperFileMode(helperName)) === 'written') {
          written.push(`.claude/helpers/${helperName}`);
        }
      }
    }

    // 1. Statusline fallback — only generate if source copy above didn't cover it
    const statuslinePath = path.join(targetDir, '.claude', 'helpers', 'statusline.cjs');
    if (
      !newerHelpers &&
      (!sourceHelpersForUpgrade ||
        !fs.existsSync(path.join(sourceHelpersForUpgrade, 'statusline.cjs')))
    ) {
      const statuslineContent = generateStatuslineScript(upgradeOptions);
      const written = fs.existsSync(statuslinePath) ? result.updated : result.created;
      if (guard.write(statuslinePath, statuslineContent) === 'written') {
        written.push('.claude/helpers/statusline.cjs');
      }
    }

    recordHelpersVersion(targetDir);

    // 1.4. Refresh installed agents whose body matches the bundle, so older
    // installs get the when_to_use/tags/category the pick index ranks on.
    // Agents with a locally edited body are kept and reported.
    const sourceAgentsForUpgrade = findSourceDir('agents');
    if (sourceAgentsForUpgrade) {
      const agentRefresh = refreshBundledAgents(
        path.join(targetDir, '.claude', 'agents'),
        sourceAgentsForUpgrade,
        editedAgentCheck(targetDir),
      );
      result.refreshedAgents = agentRefresh.refreshed;
      result.keptAgents = agentRefresh.kept;
      result.updated.push(...agentRefresh.refreshed.map((rel) => `.claude/agents/${rel}`));
    }

    // 1.5. Refresh CLAUDE.md and .monomind/CAPABILITIES.md through their
    // managed blocks (i-035). Before this, `init upgrade` never called
    // writeClaudeMd or writeCapabilitiesDoc at all, so any fix to what the
    // generators write never reached a project that had already run `init`
    // once. Those writers take an InitOptions + InitResult shape distinct
    // from UpgradeResult — build a throwaway InitResult, call the same
    // writers `init` itself uses, and fold the outcome back into
    // updated/created based on whether the file existed beforehand.
    const claudeMdPath = path.join(targetDir, 'CLAUDE.md');
    const capabilitiesPath = path.join(monomindDir(targetDir), 'CAPABILITIES.md');
    const claudeMdExisted = fs.existsSync(claudeMdPath);
    const capabilitiesExisted = fs.existsSync(capabilitiesPath);
    // i-035 reviewer MINOR 5: writeClaudeMd/writeCapabilitiesDoc both skip
    // the actual disk write when the merged content is byte-identical to
    // what's already there (their own mtime-stability guard) — read the
    // "before" bytes here so a genuine no-op `init upgrade` doesn't get
    // reported as "updated" when nothing on disk actually changed.
    const claudeMdBefore = claudeMdExisted ? fs.readFileSync(claudeMdPath, 'utf-8') : null;
    const capabilitiesBefore = capabilitiesExisted
      ? fs.readFileSync(capabilitiesPath, 'utf-8')
      : null;
    await upgradeClaudeMd(targetDir, upgradeOptions, docsResult);
    await writeCapabilitiesDoc(targetDir, upgradeOptions, docsResult);
    if (!claudeMdExisted) {
      result.created.push('CLAUDE.md');
    } else if (fs.readFileSync(claudeMdPath, 'utf-8') !== claudeMdBefore) {
      result.updated.push('CLAUDE.md');
    }
    if (!capabilitiesExisted) {
      result.created.push('.monomind/CAPABILITIES.md');
    } else if (fs.readFileSync(capabilitiesPath, 'utf-8') !== capabilitiesBefore) {
      result.updated.push('.monomind/CAPABILITIES.md');
    }

    // 1.5b. Migrate legacy multi-block AGENTS.md (agents-md:codex / agents-md /
    // agents-md:kimi) into one shared block without touching user text, and
    // repair Antigravity rules/statusLine paths written by older releases.
    const agentsMdMigrated = upgradeAgentsMd(targetDir, upgradeOptions, docsResult);
    const agyRepaired = repairAntigravityFiles(targetDir, upgradeOptions, guard);
    const refreshedBlocks = refreshInstructionBlocks(targetDir, upgradeOptions, docsResult);
    if (agentsMdMigrated && !refreshedBlocks.includes('AGENTS.md')) {
      result.updated.push('AGENTS.md');
    }
    for (const item of [...agyRepaired, ...refreshedBlocks]) {
      if (!result.updated.includes(item)) result.updated.push(item);
    }

    // 1.6. Collapse the one-block-per-platform copies an older install left in
    // `.agents/skills` (every platform sharing it wrote its own full copy).
    try {
      result.updated.push(...(await foldLegacySharedSkills(targetDir, guard)));
    } catch (foldError) {
      result.errors.push(
        `Shared skill fold failed: ${foldError instanceof Error ? foldError.message : String(foldError)}`,
      );
    }

    // 2. Create MISSING metrics files only (preserve existing data)
    const metricsDir = path.join(monomindDir(targetDir), 'metrics');
    const securityDir = path.join(monomindDir(targetDir), 'security');

    // v1-progress.json
    const progressPath = path.join(metricsDir, 'v1-progress.json');
    if (!fs.existsSync(progressPath)) {
      const progress = {
        version: '3.0.0',
        initialized: new Date().toISOString(),
        domains: { completed: 0, total: 5, status: 'INITIALIZING' },
        ddd: { progress: 0, modules: 0, totalFiles: 0, totalLines: 0 },
        swarm: { activeAgents: 0, maxAgents: 15, topology: 'hierarchical-mesh' },
        learning: { status: 'READY', patternsLearned: 0, sessionsCompleted: 0 },
        _note: 'Metrics will update as you use Monomind',
      };
      atomicWriteFile(progressPath, JSON.stringify(progress, null, 2));
      result.created.push('.monomind/metrics/v1-progress.json');
    } else {
      result.preserved.push('.monomind/metrics/v1-progress.json');
    }

    // monoswarm-activity.json
    const activityPath = path.join(metricsDir, 'monoswarm-activity.json');
    if (!fs.existsSync(activityPath)) {
      const activity = {
        timestamp: new Date().toISOString(),
        processes: { mcp_server: 0, estimated_agents: 0 },
        monoswarm: { active: false, agent_count: 0, coordination_active: false },
        integration: { mcp_active: false },
        _initialized: true,
      };
      atomicWriteFile(activityPath, JSON.stringify(activity, null, 2));
      result.created.push('.monomind/metrics/monoswarm-activity.json');
    } else {
      result.preserved.push('.monomind/metrics/monoswarm-activity.json');
    }

    // learning.json
    const learningPath = path.join(metricsDir, 'learning.json');
    if (!fs.existsSync(learningPath)) {
      const learning = {
        initialized: new Date().toISOString(),
        routing: { accuracy: 0, decisions: 0 },
        patterns: { shortTerm: 0, longTerm: 0, quality: 0 },
        sessions: { total: 0, current: null },
        _note: 'Intelligence grows as you use Monomind',
      };
      atomicWriteFile(learningPath, JSON.stringify(learning, null, 2));
      result.created.push('.monomind/metrics/learning.json');
    } else {
      result.preserved.push('.monomind/metrics/learning.json');
    }

    // audit-status.json
    const auditPath = path.join(securityDir, 'audit-status.json');
    if (!fs.existsSync(auditPath)) {
      const audit = {
        initialized: new Date().toISOString(),
        status: 'PENDING',
        cvesFixed: 0,
        totalCves: 3,
        lastScan: null,
        _note: `Run: ${monomindNpx()} security scan`,
      };
      atomicWriteFile(auditPath, JSON.stringify(audit, null, 2));
      result.created.push('.monomind/security/audit-status.json');
    } else {
      result.preserved.push('.monomind/security/audit-status.json');
    }

    // 3. Merge settings if requested
    if (upgradeSettings) {
      const settingsPath = path.join(targetDir, '.claude', 'settings.json');
      if (fs.existsSync(settingsPath) && fs.statSync(settingsPath).size > MAX_EXEC_FILE_BYTES) {
        guard.warnings.push(SETTINGS_TOO_LARGE); // the user's file: never replaced
      } else if (fs.existsSync(settingsPath)) {
        try {
          const existingSettings = readSettingsObject(settingsPath);
          const hookReport: string[] = [];
          const mergedSettings = mergeSettingsForUpgrade(existingSettings, hookReport);
          // #655: a retired Agent Teams flag is the one value upgrade removes; keep the
          // file as it was so the removal can be undone by hand.
          if (hookReport.some((r) => r.startsWith('env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS')))
            fs.copyFileSync(settingsPath, `${settingsPath}.bak-agent-teams`);
          // Read again: the merge shares objects with `existingSettings`.
          const before = readSettingsObject(settingsPath);
          if (JSON.stringify(before) !== JSON.stringify(mergedSettings)) {
            atomicWriteFile(settingsPath, JSON.stringify(mergedSettings, null, 2));
            result.updated.push('.claude/settings.json');
          }
          result.settingsUpdated = [
            ...hookReport,
            ...['TeammateIdle', 'TaskCompleted']
              .filter((event) => before.hooks && event in before.hooks)
              .map((event) => `hooks.${event} (removed — not a valid Claude Code hook)`),
          ];
        } catch (settingsError) {
          guard.warnings.push(
            keepUnmergedSettings(settingsPath, targetDir, settingsError, guard.backupDir),
          );
        }
      } else {
        // Create new settings.json with defaults
        const defaultSettings = generateSettings(DEFAULT_INIT_OPTIONS);
        atomicWriteFile(settingsPath, JSON.stringify(defaultSettings, null, 2));
        result.created.push('.claude/settings.json');
        result.settingsUpdated = ['Created new settings.json'];
      }
    }

    // Every upgrade, not only --settings: hook commands find node outside
    // PATH, from the record written here.
    moveHookCommands(targetDir, result, guard);
    if (!recordNodePath(targetDir)) guard.warnings.push(NODE_PATH_WARNING);

    // 4. Add monomind's allow rules an existing settings.json lacks (every
    // upgrade, not only --settings), so new generated commands stop prompting,
    // and replace retired monomind shell guards (e.g. default-on Stop kg-distill).
    addAllowRulesToSettings(targetDir, result, guard);
    refreshLegacyGuardsInSettings(targetDir, result, guard);

    // The generated pins follow the CLI.
    const repin = repinMcpConfig(targetDir, guard.backupDir);
    if (repin.status === 'repinned') result.updated.push(repinnedLabel(repin.from, repin.to));
    else if (repin.status === 'kept') guard.warnings.push(keptPinWarning(repin.from, repin.why));
    const opencodeRepair = repairOpencodeConfig(targetDir, guard.backupDir, guard.warnings);
    if (opencodeRepair) result.updated.push(opencodeRepair);
    result.updated.push(
      ...repinPlatformConfigs(targetDir, guard.backupDir),
      ...repinPostCommitHooks(targetDir, guard),
    );

    // Both routing indexes are generated, never copied: rebuild them now so
    // the project's own and the user's (~/.claude) agents and skills replace
    // any stale snapshot.
    indexProject(targetDir, result, sourceHelpersForUpgrade);

    finalizeGuard(docsResult);
    result.kept = docsResult.kept;
    result.warnings = docsResult.warnings;
    pruneBackups(targetDir);
  } catch (error) {
    result.success = false;
    result.errors.push(error instanceof Error ? error.message : String(error));
  }

  return result;
}

// Split out of this module; re-exported so existing importers keep working.
export { executeUpgradeWithMissing } from './upgrade-missing.js';
