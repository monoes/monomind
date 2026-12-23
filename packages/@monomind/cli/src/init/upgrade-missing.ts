/**
 * `init upgrade --add-missing`: the normal upgrade, then the skills, agents and
 * commands of the project's packs that are not there yet, and the installed
 * ones brought up to date where the user did not edit them (upgrade-assets.ts).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { isCommandDoc, isDeprecatedAgent } from './asset-maps.js';
import { copyDirRecursive } from './fs-helpers.js';
import { installedPacks } from './pack-install.js';
import { CORE_PACK, OPTIONAL_PACKS, packEntries } from './packs.js';
import { findSourceDir } from './shared.js';
import { skillSourceRoot } from './skill-source.js';
import { executeUpgrade } from './upgrade.js';
import { refreshInstalledAssets } from './upgrade-assets.js';
import { indexProject, type UpgradeResult } from './upgrade-steps.js';

/**
 * Execute upgrade with --add-missing flag
 * Adds any new skills, agents, and commands that don't exist yet
 * @param targetDir - Target directory
 * @param upgradeSettings - If true, merge new settings into existing settings.json
 */
export async function executeUpgradeWithMissing(
  targetDir: string,
  upgradeSettings = false,
): Promise<UpgradeResult> {
  // First do the normal upgrade (pass through upgradeSettings)
  const result = await executeUpgrade(targetDir, upgradeSettings);

  if (!result.success) {
    return result;
  }

  // Initialize tracking arrays
  result.addedSkills = [];
  result.addedAgents = [];
  result.addedCommands = [];

  try {
    // Ensure target directories exist
    const skillsDir = path.join(targetDir, '.claude', 'skills');
    const agentsDir = path.join(targetDir, '.claude', 'agents');
    const commandsDir = path.join(targetDir, '.claude', 'commands');

    for (const dir of [skillsDir, agentsDir, commandsDir]) {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }

    // Find source directories
    const sourceSkillsDir = findSourceDir('skills');
    const sourceAgentsDir = findSourceDir('agents');
    const sourceCommandsDir = findSourceDir('commands');

    // Debug: Log source directories found
    if (process.env.DEBUG || process.env.MONOMIND_DEBUG) {
      console.log('[DEBUG] Source directories:');
      console.log(`  Skills: ${sourceSkillsDir || 'NOT FOUND'}`);
      console.log(`  Agents: ${sourceAgentsDir || 'NOT FOUND'}`);
      console.log(`  Commands: ${sourceCommandsDir || 'NOT FOUND'}`);
    }

    // Only the packs this project has: core plus the opt-in packs it
    // installed (GH #411). Nothing is ever deleted here.
    const installed = installedPacks(targetDir);
    const packs = [CORE_PACK, ...OPTIONAL_PACKS.filter((p) => installed.includes(p.name))];

    // Installed entries first: the ones copied below are current already.
    const refresh = refreshInstalledAssets(targetDir, packs);
    result.refreshedAssets = refresh.refreshed;
    result.keptAssets = refresh.kept;
    // The agents compared here are reported above, not as "body differs".
    result.keptAgents = result.keptAgents?.filter(
      (rel) => !refresh.examined.has(`.claude/agents/${rel}`),
    );

    // Add missing skills
    if (sourceSkillsDir) {
      const allSkills = packEntries(packs, 'skills');
      const debugMode = process.env.DEBUG || process.env.MONOMIND_DEBUG;
      if (debugMode) {
        console.log(`[DEBUG] Checking ${allSkills.length} skills from the installed packs`);
      }
      for (const skillName of allSkills) {
        const sourcePath = path.join(skillSourceRoot(sourceSkillsDir, skillName), skillName);
        const targetPath = path.join(skillsDir, skillName);
        const sourceExists = fs.existsSync(sourcePath);
        const targetExists = fs.existsSync(targetPath);

        if (debugMode) {
          console.log(
            `[DEBUG] Skill '${skillName}': source=${sourceExists}, target=${targetExists}`,
          );
        }

        if (sourceExists && !targetExists) {
          copyDirRecursive(sourcePath, targetPath);
          result.addedSkills.push(skillName);
          result.created.push(`.claude/skills/${skillName}`);
        }
      }

      // Mirror added skills to .gemini/skills/ and .agents/skills/ (#100),
      // only where the project already has that platform's tree (#420):
      // upgrade keeps the project's platforms and never adds new ones.
      if (result.addedSkills.length > 0) {
        const mirrorDirs = ['.gemini', '.agents']
          .filter((dir) => fs.existsSync(path.join(targetDir, dir)))
          .map((dir) => path.join(targetDir, dir, 'skills'));
        for (const mirrorDir of mirrorDirs) {
          fs.mkdirSync(mirrorDir, { recursive: true });
          for (const skillName of result.addedSkills) {
            const sourcePath = path.join(skillSourceRoot(sourceSkillsDir, skillName), skillName);
            if (fs.existsSync(sourcePath)) {
              copyDirRecursive(sourcePath, path.join(mirrorDir, skillName));
            }
          }
        }
      }
    }

    // Add missing agents
    if (sourceAgentsDir) {
      for (const agentCategory of packEntries(packs, 'agents')) {
        const sourcePath = path.join(sourceAgentsDir, agentCategory);
        const targetPath = path.join(agentsDir, agentCategory);

        if (fs.existsSync(sourcePath) && !fs.existsSync(targetPath)) {
          if (fs.statSync(sourcePath).isDirectory()) {
            copyDirRecursive(sourcePath, targetPath, isDeprecatedAgent);
          } else if (!isDeprecatedAgent(sourcePath)) {
            fs.mkdirSync(path.dirname(targetPath), { recursive: true });
            fs.copyFileSync(sourcePath, targetPath);
          } else {
            continue;
          }
          result.addedAgents.push(agentCategory);
          result.created.push(`.claude/agents/${agentCategory}`);
        }
      }
    }

    // Add missing commands
    if (sourceCommandsDir) {
      for (const cmdName of packEntries(packs, 'commands')) {
        const sourcePath = path.join(sourceCommandsDir, cmdName);
        const targetPath = path.join(commandsDir, cmdName);

        if (fs.existsSync(sourcePath) && !fs.existsSync(targetPath)) {
          if (fs.statSync(sourcePath).isDirectory()) {
            copyDirRecursive(sourcePath, targetPath, (p) =>
              isCommandDoc(path.relative(sourceCommandsDir, p)),
            );
          } else {
            fs.mkdirSync(path.dirname(targetPath), { recursive: true });
            fs.copyFileSync(sourcePath, targetPath);
          }
          result.addedCommands.push(cmdName);
          result.created.push(`.claude/commands/${cmdName}`);
        }
      }
    }
  } catch (error) {
    result.errors.push(
      `Add missing failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // Newly added agents and skills join the indexes built by executeUpgrade.
  const changed = [result.addedSkills, result.addedAgents, result.addedCommands];
  if (changed.some((list) => list?.length) || result.refreshedAssets?.length) {
    indexProject(targetDir, result);
  }

  return result;
}
