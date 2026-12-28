/**
 * CLI Doctor Command
 * System diagnostics, dependency checks, config validation
 *
 * github.com/monoes/monomind
 */

import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { MACHINE_ONLY_CHECKS } from '../init/fast-path.js';
import { readInitManifest } from '../init/init-manifest.js';
import { output } from '../output.js';
import { platformInstallState, runPlatformsDoctor } from '../platform-adapters/platform-doctor.js';
import type { Command, CommandContext, CommandResult } from '../types.js';
import { monomindDir } from '../utils/setup-dir.mjs';
import { withoutRuntimeInstall } from '../utils/transformers-loader.js';
import { checkCatalog, checkOrgSkills } from './doctor-catalog-checks.js';
import { checkTokenCostSettings } from './doctor-cost-checks.js';
import { checkDecisionModel, checkDecisionModelIfConfigured } from './doctor-decision-checks.js';
import { checkEmbeddingCoverage, checkSearchReranker } from './doctor-embedding-checks.js';
import type { HealthCheck } from './doctor-env-checks.js';
import {
  checkBuildTools,
  checkClaudeCode,
  checkClaudeRuntime,
  checkCrashReporting,
  checkDiskSpace,
  checkGit,
  checkGitRepo,
  checkNodeVersion,
  checkNpmVersion,
  checkUsageCounters,
  checkVersionFreshness,
  installClaudeCode,
} from './doctor-env-checks.js';
import { checkHookMonograph } from './doctor-hook-monograph-checks.js';
import { checkHookSettings } from './doctor-hook-settings-checks.js';
import { type DoctorResult, doctorJsonPayload } from './doctor-json.js';
import { checkMemoryKgIndex, fixMemoryKgIndex } from './doctor-kg-index-checks.js';
import { checkKgNudge } from './doctor-kg-nudge.js';
import { checkListingBudget } from './doctor-listing-checks.js';
import { checkMcpPins, fixMcpPin, mcpPinCurrent } from './doctor-mcp-pin-checks.js';
import { checkMemoryStoreLink } from './doctor-memory-link-checks.js';
import {
  DOCTOR_MODE_OPTIONS,
  doctorError,
  modeLabel,
  resolveDoctorMode,
  skippedCheck,
} from './doctor-mode.js';
import {
  checkMonoesTokenExposure,
  checkMonoesTools,
  fixMonoesTools,
} from './doctor-monoes-checks.js';
import { checkNativeBindings } from './doctor-native-checks.js';
import { checkPick, checkRunningMcpServer } from './doctor-pick-checks.js';
import {
  checkAgentRegistry,
  checkApiKeys,
  checkAppleDoubleSidecars,
  checkConfigFile,
  checkDeprecatedSkills,
  checkDocumentExtractors,
  checkGitignoreCoverage,
  checkGuidanceGates,
  checkHelpersFresh,
  checkKnowledgeCorpus,
  checkMcpServers,
  checkMemoryDatabase,
  checkMemoryKnowledgeGraph,
  checkMemoryProficiency,
  checkMetricsFreshness,
  checkMonoesIntegration,
  checkMonoesMemory,
  checkMonograph,
  checkMonographFreshness,
  checkMonographSemantic,
  checkProjectRoot,
  checkSecondBrainModel,
  checkSecurityAuditFindings,
  checkSharedInstructions,
  fixAppleDoubleSidecars,
  fixGitignoreCoverage,
  fixKnowledgeCorpus,
  fixPostTaskGraphEntries,
  fixStaleHelpers,
} from './doctor-project-checks.js';
import { checkRuntimeReadiness } from './doctor-runtime-readiness.js';
import { checkSupplyChain } from './doctor-supply-chain-checks.js';

function formatCheck(check: HealthCheck): string {
  const icon =
    check.status === 'pass'
      ? output.success('✓')
      : check.status === 'warn'
        ? output.warning('⚠')
        : check.status === 'info'
          ? output.dim('ℹ')
          : check.status === 'skipped'
            ? output.dim('-')
            : output.error('✗');
  return `${icon} ${check.name}: ${check.message}`;
}

export const doctorCommand: Command = {
  name: 'doctor',
  description: 'System diagnostics and health checks',
  options: [
    {
      name: 'fix',
      short: 'f',
      description:
        'Apply local fixes (helper files, the .mcp.json version pin, monoes tool shims, .gitignore entries, memory graph index) and show fix commands for the rest',
      type: 'boolean',
      default: false,
    },
    {
      name: 'install',
      short: 'i',
      description: 'Auto-install missing dependencies (Claude Code CLI)',
      type: 'boolean',
      default: false,
    },
    {
      name: 'component',
      short: 'c',
      description:
        'Check specific component (agent-runtimes, api, appledouble, catalog, claude, claude-runtime, config, cost-settings, crash-reporting, dashboard-token, decision, deprecated, disk, doc-extractors, documents, freshness, gates, git, gitignore, graph-freshness, graph-semantic, helpers, hook-monograph, hook-settings, jev, kg, kg-index, kg-nudge, knowledge, listing, mcp, mcp-pin, mcp-running, memory, memory-pkg, memory-proficiency, metrics-freshness, monoes, monoes-token, monoes-tools, monograph, native, native-modules, node, npm, org-skills, pick, platforms, project-root, registry, reranker, second-brain, security-audit, sidecars, supply-chain, typescript, usage-counters, version)',
      type: 'string',
    },
    { name: 'verbose', short: 'v', description: 'Verbose output', type: 'boolean', default: false },
    {
      name: 'json',
      description:
        'Print the results as JSON on stdout (human text goes to stderr) — for programs such as mono-agent',
      type: 'boolean',
      default: false,
    },
    ...DOCTOR_MODE_OPTIONS,
  ],
  examples: [
    { command: 'monomind doctor', description: 'Run full health check' },
    {
      command: 'monomind doctor --fix',
      description: 'Apply the local fixes doctor can make and list commands for the rest',
    },
    {
      command: 'monomind doctor --json',
      description: 'Machine-readable results (add --fix to apply fixes)',
    },
    {
      command: 'monomind doctor --json --offline',
      description: 'Health check that changes no file and uses no network',
    },
    { command: 'monomind doctor --install', description: 'Auto-install missing dependencies' },
    { command: 'monomind doctor -c version', description: 'Check for stale npx cache' },
    { command: 'monomind doctor -c claude', description: 'Check Claude Code CLI only' },
    {
      command: 'monomind doctor -c mcp',
      description: 'Start the configured MCP server and verify it answers initialize',
    },
    {
      command: 'monomind doctor -c pick',
      description:
        'Agent/skill picking: registry, skill index, decision model, eval score, adherence (not in the default run)',
    },
    {
      command: 'monomind doctor -c monoes-tools --install',
      description:
        'Check/fix monotask, mono-agent, mono-clip install issues (opt-in, not in the default run)',
    },
  ],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    if (!(ctx.flags.json || ctx.flags.format === 'json')) return runDoctor(ctx, false);
    // stdout carries only the JSON payload; everything a check or fix
    // prints goes to stderr meanwhile.
    const previous = output.setOutputStream(process.stderr);
    let result: CommandResult;
    try {
      result = await runDoctor(ctx, true);
    } finally {
      output.setOutputStream(previous);
    }
    output.printJson(doctorJsonPayload(ctx, result));
    return result;
  },
};

async function runDoctor(ctx: CommandContext, json: boolean): Promise<CommandResult> {
  const showFix = ctx.flags.fix as boolean;
  const autoInstall = ctx.flags.install as boolean;
  const component = ctx.flags.component as string;
  // Internal (init's post-write pass, #425): print only the final warn/fail
  // lines, after fixes — never a pre-fix line a fix then contradicts.
  const problemsOnly = ctx.flags.problemsOnly === true;
  const say = (line?: string) => !problemsOnly && output.writeln(line);
  const mode = resolveDoctorMode(ctx.flags);
  if (mode.error) return doctorError(mode.error);
  const cwd = ctx.cwd || process.cwd(); // `init --project <dir>` runs doctor on <dir>
  const checkPlatforms = async (): Promise<HealthCheck> => {
    const reports = await runPlatformsDoctor({ path: cwd, scope: 'project' });
    const manifestPlatforms = readInitManifest(cwd)?.platforms;
    const managed = reports
      .filter((report) => platformInstallState(report, 'project', manifestPlatforms) === 'managed')
      .map((report) => report.platform);
    const legacy = [...new Set(reports.flatMap((report) => report.legacy.findings))];
    const parts = [managed.length ? `managed: ${managed.join(', ')}` : 'none managed'];
    if (legacy.length) parts.push(`legacy: ${legacy.join(', ')}`);
    return {
      name: 'Platform Adapters',
      status: 'info',
      message: `${parts.join('; ')} (run \`monomind platforms doctor\` for details)`,
    };
  };

  say();
  say(output.bold('MonoMind Doctor'));
  say(output.dim('System diagnostics and health check'));
  say(output.dim('─'.repeat(50)));
  if (modeLabel(mode)) say(output.dim(modeLabel(mode)));
  say();

  // Capability-aware scoping: skip code-specific checks in non-code directories
  // (e.g. document/media/data-only projects created via `monomind init`).
  let isCodeProject = true;
  try {
    const { loadFingerprint } = await import('../capabilities/index.js');
    const stateDir = monomindDir(cwd);
    const fingerprint = await loadFingerprint(stateDir);
    isCodeProject = !fingerprint || fingerprint.capabilities.code.confidence >= 0.1;
  } catch {
    // Fingerprint unavailable — default to treating this as a code project
    // so existing behavior is unaffected when the capabilities module can't load.
    isCodeProject = true;
  }

  type CheckFn = () => Promise<HealthCheck | HealthCheck[]>;
  // Each check is paired with its component id (the `-c` name), which is
  // also how `--json` identifies results.
  const alwaysOnChecks: [string, CheckFn][] = [
    ['version', () => checkVersionFreshness({ readOnly: mode.readOnly })],
    ['node', checkNodeVersion],
    ['npm', checkNpmVersion],
    ['claude', checkClaudeCode],
    ['claude-runtime', checkClaudeRuntime],
    ['agent-runtimes', checkRuntimeReadiness],
    ['config', checkConfigFile],
    ['project-root', checkProjectRoot],
    ['memory', checkMemoryDatabase],
    ['memory', checkMemoryStoreLink],
    ['disk', checkDiskSpace],
    ['monograph', checkMonograph],
    ['memory-pkg', checkMonoesMemory],
    ['helpers', () => checkHelpersFresh(cwd)],
    ['monoes', checkMonoesIntegration],
    ['gates', () => checkGuidanceGates(cwd)],
    ['hook-settings', () => checkHookSettings(ctx.cwd || process.cwd())],
    ['registry', () => checkAgentRegistry({ readOnly: mode.readOnly, cwd })],
    ['git', checkGit],
    ['api', checkApiKeys],
    ['memory-proficiency', checkMemoryProficiency],
    ['metrics-freshness', checkMetricsFreshness],
    ['security-audit', checkSecurityAuditFindings],
    ['second-brain', checkSecondBrainModel],
    ['reranker', checkSearchReranker],
    ['kg', checkMemoryKnowledgeGraph],
    ['kg-nudge', checkKgNudge],
    ['kg-index', () => checkMemoryKgIndex({ cwd })],
    ['knowledge', checkKnowledgeCorpus],
    ['embeddings', checkEmbeddingCoverage],
    ['appledouble', () => checkAppleDoubleSidecars(cwd)],
    ['documents', checkDocumentExtractors],
    // Config-only (no network), and only when Jev env is set: an unconfigured
    // full doctor run prints exactly what it printed before. `-c jev` probes.
    ['jev', () => checkDecisionModelIfConfigured()],
    // i-055-cli's consent gate applies to every project regardless of
    // whether it has code (a document/media-only project can still crash
    // and needs to know its crash-reporting state) — alwaysOnChecks, not
    // codeOnlyChecks.
    ['crash-reporting', checkCrashReporting],
    ['usage-counters', () => checkUsageCounters({ cwd: ctx.cwd || process.cwd() })],
    ['cost-settings', () => checkTokenCostSettings(ctx.cwd || process.cwd())],
    ['org-skills', () => checkOrgSkills(ctx.cwd || process.cwd(), mode.readOnly)],
    ['supply-chain', () => checkSupplyChain(ctx.cwd || process.cwd())],
    ['deprecated', () => checkDeprecatedSkills(ctx.cwd || process.cwd())],
    ['listing', () => checkListingBudget(cwd)],
    ['shared-instructions', () => checkSharedInstructions(ctx.cwd || process.cwd())],
  ];
  const codeOnlyChecks: [string, CheckFn][] = [
    ['git-repo', () => checkGitRepo(cwd)],
    ['native', checkNativeBindings],
    ['mcp', checkMcpServers],
    ['mcp-pin', () => checkMcpPins(cwd)],
    ['mcp-running', () => checkRunningMcpServer(ctx.cwd || process.cwd())],
    ['typescript', () => checkBuildTools(cwd)],
    ['graph-freshness', checkMonographFreshness],
    ['graph-semantic', () => checkMonographSemantic(ctx.cwd || process.cwd())],
    ['hook-monograph', () => checkHookMonograph(cwd, { readOnly: mode.readOnly })],
    ['gitignore', () => checkGitignoreCoverage(ctx.cwd || process.cwd())],
    ['monoes-token', checkMonoesTokenExposure],
    ['platforms', checkPlatforms],
  ];

  // Platform & plugin-mode scoping: skip Claude-only checks on non-Claude
  // projects and skip local `.claude/` asset checks under `--as-plugin`.
  const manifest = readInitManifest(cwd);
  const asPlugin = manifest?.asPlugin === true;
  const usesClaude = manifest?.platforms?.length
    ? manifest.platforms.includes('claude')
    : existsSync(path.join(cwd, '.claude', 'settings.json')) ||
        existsSync(path.join(cwd, 'CLAUDE.md')) ||
        existsSync(path.join(cwd, '.mcp.json'))
      ? true
      : !(
          existsSync(path.join(cwd, '.codex', 'config.toml')) ||
          existsSync(path.join(cwd, 'opencode.json')) ||
          existsSync(path.join(cwd, '.kimi-code'))
        );
  const CLAUDE_ONLY_CHECK_IDS = new Set([
    'claude',
    'claude-runtime',
    'gates',
    'hook-settings',
    'registry',
    'api',
  ]);
  const PLUGIN_SKIPPED_CHECK_IDS = new Set(['helpers', 'gates', 'hook-settings', 'registry']);

  const allChecks: [string, CheckFn][] = (
    isCodeProject ? [...alwaysOnChecks, ...codeOnlyChecks] : alwaysOnChecks
  ).filter(
    ([id]) =>
      (usesClaude || !CLAUDE_ONLY_CHECK_IDS.has(id)) &&
      (!asPlugin || !PLUGIN_SKIPPED_CHECK_IDS.has(id)),
  );

  const componentMap: Record<string, () => Promise<HealthCheck | HealthCheck[]>> = {
    version: () => checkVersionFreshness({ readOnly: mode.readOnly }),
    freshness: () => checkVersionFreshness({ readOnly: mode.readOnly }),
    node: checkNodeVersion,
    npm: checkNpmVersion,
    claude: checkClaudeCode,
    'claude-runtime': checkClaudeRuntime,
    'agent-runtimes': checkRuntimeReadiness,
    config: checkConfigFile,
    'project-root': checkProjectRoot,
    memory: async () => [await checkMemoryDatabase(), await checkMemoryStoreLink()],
    api: checkApiKeys,
    git: checkGit,
    // i-312: asking for the MCP check by name means "is my server actually
    // usable", so this one starts it and speaks `initialize`. The full
    // `doctor` run keeps the registry-only check — a start-up probe there
    // would spawn a subprocess (and, with an npx entry, possibly a package
    // download) on every invocation, interactive and CI alike.
    mcp: () => checkMcpServers({ probe: true }),
    'mcp-pin': () => checkMcpPins(cwd),
    'mcp-running': () => checkRunningMcpServer(ctx.cwd || process.cwd()),
    disk: checkDiskSpace,
    'second-brain': checkSecondBrainModel,
    reranker: checkSearchReranker,
    kg: checkMemoryKnowledgeGraph,
    'kg-nudge': checkKgNudge,
    'kg-index': () => checkMemoryKgIndex({ cwd }),
    knowledge: checkKnowledgeCorpus,
    embeddings: checkEmbeddingCoverage,
    appledouble: () => checkAppleDoubleSidecars(cwd),
    sidecars: () => checkAppleDoubleSidecars(cwd),
    typescript: () => checkBuildTools(cwd),
    monograph: checkMonograph,
    'graph-freshness': checkMonographFreshness,
    'graph-semantic': () => checkMonographSemantic(),
    'hook-monograph': () => checkHookMonograph(cwd, { readOnly: mode.readOnly }),
    native: checkNativeBindings,
    'native-modules': checkNativeBindings,
    'memory-pkg': checkMonoesMemory,
    helpers: () => checkHelpersFresh(cwd),
    monoes: checkMonoesIntegration,
    gates: () => checkGuidanceGates(cwd),
    'hook-settings': () => checkHookSettings(ctx.cwd || process.cwd()),
    gitignore: () => checkGitignoreCoverage(ctx.cwd || process.cwd()),
    'cost-settings': () => checkTokenCostSettings(ctx.cwd || process.cwd()),
    registry: () => checkAgentRegistry({ readOnly: mode.readOnly, cwd }),
    'memory-proficiency': checkMemoryProficiency,
    'monoes-tools': checkMonoesTools,
    'monoes-token': checkMonoesTokenExposure,
    // i-052 commit 3: same function as 'monoes-token' — it now covers
    // both credentials (see checkMonoesTokenExposure's own doc comment)
    // and is already always-on, so this alias exists purely so a user
    // (or an incident writeup) can find the check by the name of the
    // credential that leaked, not just the one that motivated the
    // original i-066 check.
    'dashboard-token': checkMonoesTokenExposure,
    'metrics-freshness': checkMetricsFreshness,
    'security-audit': checkSecurityAuditFindings,
    documents: checkDocumentExtractors,
    'doc-extractors': checkDocumentExtractors,
    jev: () => checkDecisionModel({ probe: true }),
    decision: () => checkDecisionModel({ probe: true }),
    platforms: checkPlatforms,
    'crash-reporting': checkCrashReporting,
    'usage-counters': () => checkUsageCounters({ cwd: ctx.cwd || process.cwd() }),
    catalog: () => checkCatalog(ctx.cwd || process.cwd()),
    'org-skills': () => checkOrgSkills(ctx.cwd || process.cwd(), mode.readOnly),
    'supply-chain': () => checkSupplyChain(ctx.cwd || process.cwd()),
    deprecated: () => checkDeprecatedSkills(ctx.cwd || process.cwd()),
    listing: () => checkListingBudget(cwd),
    'shared-instructions': () => checkSharedInstructions(ctx.cwd || process.cwd()),
    // Opt-in: rebuilds stale indexes and scores the eval set, so it stays out
    // of the default run.
    pick: () => checkPick(ctx.cwd || process.cwd()),
  };

  if (component && !componentMap[component]) {
    output.writeln(output.error(`Unknown component: "${component}"`));
    output.writeln(`Valid components: ${Object.keys(componentMap).sort().join(', ')}`);
    return {
      success: false,
      exitCode: 1,
      data: {
        passed: 0,
        warnings: 0,
        failed: 1,
        results: [],
        error: `unknown component "${component}"`,
      },
    };
  }

  const checksToRun: [string, CheckFn][] = component
    ? [[component, componentMap[component]]]
    : // Internal (init under --json or CI): the version check is an `npm view`
      // round trip to the registry that no one is there to act on.
      ctx.flags.skipMachineChecks === true
      ? allChecks.filter(([id]) => !MACHINE_ONLY_CHECKS.has(id))
      : ctx.flags.skipVersionCheck === true
        ? allChecks.filter(([id]) => id !== 'version')
        : allChecks;
  const results: DoctorResult[] = [];
  const fixOutcomes: { component: string; outcome: 'applied' | 'failed' }[] = [];
  const fixes: string[] = [];

  // Checks are run sequentially rather than via Promise.all/allSettled — several
  // of them shell out (git, npm, npx tsc, claude --version, etc.), and running
  // those concurrently was observed to race/fail intermittently. The checks are
  // individually fast, so sequential execution has no meaningful cost.
  const spinner = output.createSpinner({ text: 'Running health checks...', spinner: 'dots' });
  // The spinner writes to process.stdout directly; in JSON mode that
  // would corrupt the payload.
  if (!json && !problemsOnly) spinner.start();

  try {
    const settled = await withoutRuntimeInstall(async () => {
      const out: DoctorResult[] = [];
      for (const [id, check] of checksToRun) {
        try {
          const result = skippedCheck(id, mode, Boolean(component)) ?? (await check());
          for (const r of Array.isArray(result) ? result : [result])
            out.push({ ...r, component: id });
        } catch (err) {
          out.push({
            name: 'Check',
            status: 'fail',
            message: err instanceof Error ? err.message : 'Unknown error',
            component: id,
          });
        }
      }
      return out;
    });
    spinner.stop();

    for (const r of settled) {
      results.push(r);
      say(formatCheck(r));
      if (r.fix && r.status === 'fail') say(output.dim(`  Fix: ${r.fix}`));
      else if (r.fix && r.status === 'warn') say(output.dim(`  Hint: ${r.fix}`));
      if (r.fix && (r.status === 'fail' || r.status === 'warn')) fixes.push(`${r.name}: ${r.fix}`);
    }
  } catch {
    spinner.stop();
    output.writeln(output.error('Failed to run health checks'));
  }

  // `--fix` applies the lightweight, local, no-network fixes (helper files,
  // monoes CLI tool shims) — its description says "show fix commands" but
  // silently doing nothing for these two beyond printing a hint is a worse
  // outcome than just fixing them, and copying a bundled file locally is
  // nothing like installing a package. `--install` additionally covers the
  // Claude Code CLI, which is a real install (network fetch + binary setup)
  // — kept opt-in separately so `--fix` alone never triggers that. A fix that
  // deletes or rewrites what the user keeps (stored data, files, .gitignore)
  // needs `--fix`: `--install` alone never runs it.
  if (autoInstall || showFix) {
    const needsFix = (name: string) =>
      results.some((r) => r.name === name && (r.status === 'warn' || r.status === 'fail'));
    const applyFix = async (
      name: string,
      component: string,
      fix: () => Promise<boolean | null>, // null: nothing needed fixing
      recheck: () => Promise<HealthCheck>,
    ) => {
      const fixed = await fix();
      if (fixed !== null) fixOutcomes.push({ component, outcome: fixed ? 'applied' : 'failed' });
      if (!fixed) return;
      const newCheck = await recheck();
      const idx = results.findIndex((r) => r.name === name);
      if (idx !== -1) {
        results[idx] = { ...newCheck, component: results[idx].component };
        const fixIdx = fixes.findIndex((f) => f.startsWith(`${name}:`));
        if (fixIdx !== -1 && newCheck.status === 'pass') fixes.splice(fixIdx, 1);
      }
      say(formatCheck(newCheck));
    };

    if (autoInstall && needsFix('Claude Code CLI'))
      await applyFix('Claude Code CLI', 'claude', installClaudeCode, checkClaudeCode);
    // Never under --offline: its fixes run brew/curl/sudo installers.
    if (!mode.offline && needsFix('monoes Tools'))
      await applyFix('monoes Tools', 'monoes-tools', fixMonoesTools, checkMonoesTools);
    // `keepGitignore` (internal, #868): `init --if-missing` found a .gitignore.
    if (showFix && needsFix('Gitignore Coverage') && ctx.flags.keepGitignore !== true)
      await applyFix(
        'Gitignore Coverage',
        'gitignore',
        () => fixGitignoreCoverage(ctx.cwd || process.cwd()),
        () => checkGitignoreCoverage(ctx.cwd || process.cwd()),
      );
    if (showFix && needsFix('Memory KG Index'))
      await applyFix(
        'Memory KG Index',
        'kg-index',
        () => fixMemoryKgIndex({ cwd }),
        () => checkMemoryKgIndex({ cwd }),
      );
    if (showFix && needsFix('AppleDouble Sidecars'))
      await applyFix(
        'AppleDouble Sidecars',
        'appledouble',
        async () => fixAppleDoubleSidecars(cwd) > 0,
        () => checkAppleDoubleSidecars(cwd),
      );
    // `keepMcpPin` (internal): init's doctor pass leaves the pin to init.
    if (showFix && needsFix('MCP Pin') && ctx.flags.keepMcpPin !== true)
      await applyFix(
        'MCP Pin',
        'mcp-pin',
        async () => fixMcpPin(cwd),
        async () => (await checkMcpPins(cwd))[0] ?? mcpPinCurrent(),
      );
    if (needsFix('Helper Files'))
      // `keepHelpers` (internal, #911): `init --if-missing` only creates helpers.
      await applyFix(
        'Helper Files',
        'helpers',
        () =>
          fixStaleHelpers({
            keepExisting: ctx.flags.keepHelpers === true,
            claude: ctx.flags.skipClaudeHelpers !== true,
            cwd,
          }),
        () => checkHelpersFresh(cwd),
      );
    // Like the graph check below, this reads this process's project.
    if (showFix && needsFix('Knowledge Corpus') && path.resolve(cwd) === process.cwd())
      await applyFix('Knowledge Corpus', 'knowledge', fixKnowledgeCorpus, checkKnowledgeCorpus);
    // The graph check reads this process's project, so never clean it for another `cwd`.
    if (showFix && needsFix('Memory Knowledge Graph') && path.resolve(cwd) === process.cwd())
      await applyFix(
        'Memory Knowledge Graph',
        'kg',
        fixPostTaskGraphEntries,
        checkMemoryKnowledgeGraph,
      );
  }

  const passed = results.filter((r) => r.status === 'pass').length;
  const warnings = results.filter((r) => r.status === 'warn').length;
  const failed = results.filter((r) => r.status === 'fail').length;
  const skipped = results.filter((r) => r.status === 'skipped').length;
  const data = { passed, warnings, failed, results, fixes: fixOutcomes };

  if (problemsOnly) {
    for (const r of results.filter((x) => x.status === 'warn' || x.status === 'fail')) {
      output.writeln(formatCheck(r));
      if (r.fix) output.writeln(output.dim(`  ${r.status === 'fail' ? 'Fix' : 'Hint'}: ${r.fix}`));
    }
    return failed > 0 ? { success: false, exitCode: 1, data } : { success: true, data };
  }

  output.writeln();
  output.writeln(output.dim('─'.repeat(50)));
  output.writeln();

  const summaryParts = [
    output.success(`${passed} passed`),
    warnings > 0 ? output.warning(`${warnings} warnings`) : null,
    failed > 0 ? output.error(`${failed} failed`) : null,
    skipped > 0 ? output.dim(`${skipped} skipped`) : null,
  ].filter(Boolean);
  output.writeln(`Summary: ${summaryParts.join(', ')}`);

  if (showFix && fixes.length > 0) {
    output.writeln();
    output.writeln(output.bold('Suggested Fixes:'));
    output.writeln();
    for (const fix of fixes) output.writeln(output.dim(`  ${fix}`));
  } else if (!showFix) {
    const warnFixes = results.filter((r) => r.status === 'warn' && r.fix).length;
    if (warnFixes > 0)
      output.writeln(
        output.dim(
          `\nRun with --fix to apply local fixes and see ${warnFixes} suggested fix${warnFixes > 1 ? 'es' : ''} for warnings`,
        ),
      );
  }

  if (failed > 0) {
    output.writeln();
    output.writeln(output.error('Some checks failed. Please address the issues above.'));
    return {
      success: false,
      exitCode: 1,
      data: { passed, warnings, failed, results, fixes: fixOutcomes },
    };
  } else if (warnings > 0) {
    output.writeln();
    output.writeln(output.warning('All checks passed with some warnings.'));
    return { success: true, data: { passed, warnings, failed, results, fixes: fixOutcomes } };
  }
  output.writeln();
  output.writeln(output.success('All checks passed! System is healthy.'));
  return { success: true, data: { passed, warnings, failed, results, fixes: fixOutcomes } };
}

export default doctorCommand;
