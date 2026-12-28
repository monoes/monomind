/**
 * Init wizard subcommand — interactive setup
 */

import { VERSION } from '../index.js';
import {
  applyPlatformSelection,
  chooseDefaultPlatforms,
  detectInstalledPlatforms,
  INIT_PLATFORM_LABELS,
  INIT_PLATFORMS,
} from '../init/detect-platforms.js';
import {
  DEFAULT_INIT_OPTIONS,
  executeInit,
  FULL_INIT_OPTIONS,
  type InitOptions,
  MINIMAL_INIT_OPTIONS,
} from '../init/index.js';
import { reportProjectMemory } from '../init/init-memory.js';
import { OPTIONAL_PACKS } from '../init/packs.js';
import { ingestDirectory } from '../knowledge/document-pipeline.js';
import { unembeddedWarning } from '../knowledge/search-method.js';
import { RERANKER_SIZE_LABEL } from '../memory/reranker-scorer.js';
import { output } from '../output.js';
import { MCP_FLOATING_PIN } from '../platform-adapters/renderers/mcp.js';
import { confirm, input, multiSelect, select } from '../prompt.js';
import { EMBEDDING_MODELS_SIZE_LABEL } from '../routing/model-download.js';
import type { Command, CommandContext, CommandResult } from '../types.js';

export const wizardCommand: Command = {
  name: 'wizard',
  description: 'Interactive setup wizard for comprehensive configuration',
  options: [{ name: 'pin', description: 'Version to pin in MCP config', type: 'string' }],
  action: async (ctx: CommandContext): Promise<CommandResult> => {
    output.writeln();
    output.writeln(output.bold('Monomind Setup Wizard'));
    output.writeln(output.dim('Answer questions to configure your project'));
    output.writeln();

    try {
      // Deep copies: the answers below set nested fields (skills, hooks,
      // runtime), which on a shallow copy wrote into the shared presets.
      let options: InitOptions = { ...structuredClone(DEFAULT_INIT_OPTIONS), targetDir: ctx.cwd };

      const preset = await select({
        message: 'Select configuration preset:',
        options: [
          { value: 'default', label: 'Default', hint: 'Recommended settings for most projects' },
          { value: 'minimal', label: 'Minimal', hint: 'Core features only' },
          { value: 'full', label: 'Full', hint: 'All features enabled' },
          { value: 'custom', label: 'Custom', hint: 'Choose each component' },
        ],
      });

      // #420: which platforms, asked before the component questions. The
      // installed ones come pre-selected (Claude Code if none is), all five
      // for Full. Applied after the component answers so they can't re-enable
      // Claude Code's files when it is deselected.
      const platformDefault = chooseDefaultPlatforms(detectInstalledPlatforms());
      const detectedNote =
        preset === 'full'
          ? 'Full pre-selects all five'
          : platformDefault.source === 'detected'
            ? 'pre-selected: installed here'
            : 'none detected, Claude Code pre-selected';
      const platforms = await multiSelect({
        message: `Coding platforms to set up (${detectedNote}):`,
        options: INIT_PLATFORMS.map((id) => ({
          value: id,
          label: INIT_PLATFORM_LABELS[id],
          hint: platformDefault.detected.find((d) => d.id === id)?.via.join(', ') ?? 'not detected',
          selected: preset === 'full' || platformDefault.platforms.includes(id),
        })),
      });

      if (preset === 'minimal') {
        options = { ...structuredClone(MINIMAL_INIT_OPTIONS), targetDir: ctx.cwd };
      } else if (preset === 'full') {
        options = { ...structuredClone(FULL_INIT_OPTIONS), targetDir: ctx.cwd };
      } else if (preset === 'custom') {
        const components = await multiSelect({
          message: 'Select components to initialize:',
          options: [
            {
              value: 'claudeMd',
              label: 'CLAUDE.md',
              hint: 'Swarm guidance and project configuration',
              selected: true,
            },
            {
              value: 'settings',
              label: 'settings.json',
              hint: 'Claude Code hooks configuration',
              selected: true,
            },
            {
              value: 'skills',
              label: 'Skills',
              hint: 'Skills in .claude/skills/, .gemini/skills/, .agents/skills/',
              selected: true,
            },
            {
              value: 'commands',
              label: 'Commands',
              hint: 'Claude Code commands in .claude/commands/',
              selected: true,
            },
            {
              value: 'agents',
              label: 'Agents',
              hint: 'Agent definitions in .claude/agents/',
              selected: true,
            },
            {
              value: 'helpers',
              label: 'Helpers',
              hint: 'Utility scripts in .claude/helpers/',
              selected: true,
            },
            {
              value: 'statusline',
              label: 'Statusline',
              hint: 'Shell statusline integration',
              selected: false,
            },
            {
              value: 'mcp',
              label: 'MCP',
              hint: '.mcp.json for MCP server configuration',
              selected: true,
            },
            {
              value: 'runtime',
              label: 'Runtime',
              hint: '.monomind/ directory for v1 runtime',
              selected: true,
            },
          ],
        });

        options.components.claudeMd = components.includes('claudeMd');
        options.components.settings = components.includes('settings');
        options.components.skills = components.includes('skills');
        options.components.commands = components.includes('commands');
        options.components.agents = components.includes('agents');
        options.components.helpers = components.includes('helpers');
        options.components.statusline = components.includes('statusline');
        options.components.mcp = components.includes('mcp');
        options.components.runtime = components.includes('runtime');

        if (options.components.settings) {
          const hooks = await multiSelect({
            message: 'Select hooks to enable:',
            options: [
              {
                value: 'preToolUse',
                label: 'PreToolUse',
                hint: 'Before tool execution',
                selected: true,
              },
              {
                value: 'postToolUse',
                label: 'PostToolUse',
                hint: 'After tool execution',
                selected: true,
              },
              {
                value: 'userPromptSubmit',
                label: 'UserPromptSubmit',
                hint: 'Task routing',
                selected: true,
              },
              {
                value: 'sessionStart',
                label: 'SessionStart',
                hint: 'Session initialization',
                selected: true,
              },
            ],
          });

          options.hooks.preToolUse = hooks.includes('preToolUse');
          options.hooks.postToolUse = hooks.includes('postToolUse');
          options.hooks.userPromptSubmit = hooks.includes('userPromptSubmit');
          options.hooks.sessionStart = hooks.includes('sessionStart');
        }
      }

      applyPlatformSelection(options, platforms.length > 0 ? platforms : ['claude']);

      // Core is always installed; the rest are opt-in (GH #411). Full has them all.
      const { components } = options;
      if (preset !== 'full' && (components.skills || components.commands || components.agents)) {
        options.packs = await multiSelect({
          message: 'Add opt-in packs (core is always installed):',
          options: OPTIONAL_PACKS.map((p) => ({
            value: p.name,
            label: p.name,
            hint: p.description,
            selected: false,
          })),
        });
      }

      const topology = await select({
        message: 'Select swarm topology:',
        options: [
          {
            value: 'hierarchical-mesh',
            label: 'Hierarchical Mesh',
            hint: 'Best for complex projects (recommended)',
          },
          { value: 'mesh', label: 'Mesh', hint: 'Peer-to-peer coordination' },
          { value: 'hierarchical', label: 'Hierarchical', hint: 'Tree-based coordination' },
          { value: 'adaptive', label: 'Adaptive', hint: 'Dynamic topology switching' },
        ],
      });
      options.runtime.topology = topology as InitOptions['runtime']['topology'];

      const maxAgents = await input({
        message: 'Maximum concurrent agents:',
        default: String(options.runtime.maxAgents),
        validate: (v) => {
          const n = parseInt(v, 10);
          return (!Number.isNaN(n) && n > 0 && n <= 50) || 'Enter a number between 1 and 50';
        },
      });
      options.runtime.maxAgents = parseInt(maxAgents, 10);

      const memoryBackend = await select({
        message: 'Select memory backend:',
        options: [
          { value: 'hybrid', label: 'Hybrid', hint: 'SQLite with vector search (recommended)' },
          {
            value: 'lancedb',
            label: 'LanceDB (legacy alias)',
            hint: 'Historical name — now backed by SQLite',
          },
          { value: 'sqlite', label: 'SQLite', hint: 'Standard SQL storage' },
          { value: 'memory', label: 'In-Memory', hint: 'Fast but non-persistent' },
        ],
      });
      options.runtime.memoryBackend = memoryBackend as InitOptions['runtime']['memoryBackend'];

      const enableNeural = await confirm({
        message:
          'Load the local pattern store at session start? (sets neural.enabled; no model is trained)',
        default: options.runtime.enableNeural,
      });
      options.runtime.enableNeural = enableNeural;

      output.writeln(
        output.dim(
          `Answering yes downloads the local embedding models (${EMBEDDING_MODELS_SIZE_LABEL}) and search reranker (${RERANKER_SIZE_LABEL}) when online.`,
        ),
      );
      const enableEmbeddings = await confirm({
        message: 'Enable ONNX embedding system with hyperbolic support?',
        default: true,
      });

      let embeddingModel = DEFAULT_INIT_OPTIONS.embeddings.model;
      if (enableEmbeddings) {
        embeddingModel = await select({
          message: 'Select embedding model:',
          options: [
            {
              value: DEFAULT_INIT_OPTIONS.embeddings.model,
              label: 'GTE ModernBERT Base (768d)',
              hint: 'The model memory search uses (recommended)',
            },
            {
              value: 'Xenova/all-MiniLM-L6-v2',
              label: 'MiniLM L6 (384d)',
              hint: 'Fast, lightweight',
            },
            {
              value: 'Xenova/all-mpnet-base-v2',
              label: 'MPNet Base (768d)',
              hint: 'Higher quality, more memory',
            },
          ],
        });
      }

      const pinFlag = ctx.flags.pin;
      const pin =
        ctx.flags['no-pin'] === true
          ? MCP_FLOATING_PIN
          : pinFlag === true
            ? VERSION
            : typeof pinFlag === 'string'
              ? pinFlag
              : undefined;
      if (pin) options.mcp = { ...options.mcp, pin, userPin: typeof pinFlag === 'string' };

      output.writeln();
      const spinner = output.createSpinner({ text: 'Initializing...' });
      spinner.start();

      const result = await executeInit(options);

      if (!result.success) {
        spinner.fail('Initialization failed');
        for (const error of result.errors) {
          output.printError(error);
        }
        return { success: false, exitCode: 1 };
      }

      spinner.succeed('Setup complete!');

      reportProjectMemory(result.memory);
      for (const warning of result.warnings ?? []) output.printWarning(warning);

      let embeddingsInitialized = false;
      if (enableEmbeddings) {
        output.writeln();
        output.printInfo('Initializing ONNX embedding subsystem...');

        const ALLOWED_MODELS = /^[\w\-./]+$/;
        if (!ALLOWED_MODELS.test(embeddingModel)) {
          output.writeln(
            output.error(
              'Invalid model identifier. Only alphanumeric characters, hyphens, dots, and slashes are allowed.',
            ),
          );
          return { success: false, exitCode: 1 };
        }

        const { runEmbeddingsStep } = await import('../init/embeddings-step.js');
        const step = await runEmbeddingsStep(embeddingModel);
        embeddingsInitialized = step.configured;
      }

      const enableGates = await confirm({
        message: 'Enable enforcement gates? (blocks destructive commands + secrets in writes)',
        default: true,
      });

      let gatesEnabled = false;
      if (enableGates) {
        try {
          const { guidanceCommand } = await import('./guidance.js');
          const setupSub = guidanceCommand.subcommands?.find((c) => c.name === 'setup');
          const gateRes = setupSub?.action
            ? await setupSub.action({
                args: [],
                flags: { 'project-dir': ctx.cwd, _: [] },
                cwd: ctx.cwd,
                interactive: false,
              })
            : { success: false };
          if (gateRes?.success) {
            gatesEnabled = true;
            output.writeln(output.success('  ✓ Enforcement gates wired'));
          } else {
            output.writeln(
              output.dim('  Gates setup skipped (run `monomind guidance setup` manually)'),
            );
          }
        } catch {
          output.writeln(
            output.dim('  Gates setup skipped (run `monomind guidance setup` manually)'),
          );
        }
      }

      let docsIngested = 0;
      let docsChunks = 0;
      const ingestDocs = await confirm({
        message: 'Ingest documents in this folder into the knowledge graph? (Second Brain)',
        default: true,
      });

      if (ingestDocs) {
        output.writeln();
        const docSpinner = output.createSpinner({ text: 'Scanning for documents...' });
        docSpinner.start();
        try {
          const batchResult = await ingestDirectory(ctx.cwd, 'shared', {
            rootDir: ctx.cwd,
            onProgress: (_file, done, total) => {
              docSpinner.setText(`Ingesting documents... (${done}/${total})`);
            },
          });
          docsIngested = batchResult.filesProcessed;
          docsChunks = batchResult.totalChunks;
          if (docsIngested > 0) {
            docSpinner.succeed(
              `${docsIngested} document${docsIngested === 1 ? '' : 's'} ingested (${docsChunks} chunks)`,
            );
          } else {
            docSpinner.succeed('No supported documents found');
          }
          if (batchResult.unembeddedChunks)
            output.printWarning(unembeddedWarning(batchResult.unembeddedChunks));
          if (batchResult.errors.length > 0) {
            output.writeln(
              output.dim(`  ${batchResult.errors.length} file(s) skipped due to errors`),
            );
          }
        } catch (e) {
          docSpinner.fail(
            `Document ingestion failed: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }

      output.writeln();

      output.printTable({
        columns: [
          { key: 'setting', header: 'Setting', width: 20 },
          { key: 'value', header: 'Value', width: 40 },
        ],
        data: [
          { setting: 'Preset', value: preset },
          { setting: 'Topology', value: options.runtime.topology },
          { setting: 'Max Agents', value: String(options.runtime.maxAgents) },
          { setting: 'Memory Backend', value: options.runtime.memoryBackend },
          {
            setting: 'Pattern store at session start (neural.enabled)',
            value: options.runtime.enableNeural ? 'Load' : 'Skip',
          },
          {
            setting: 'Embeddings',
            value: enableEmbeddings ? `${embeddingModel} (hyperbolic)` : 'Disabled',
          },
          {
            setting: 'Packs',
            value: preset === 'full' ? 'all' : ['core', ...(options.packs ?? [])].join(', '),
          },
          { setting: 'Skills', value: `${result.summary.skillsCount} installed` },
          { setting: 'Commands', value: `${result.summary.commandsCount} installed` },
          { setting: 'Agents', value: `${result.summary.agentsCount} installed` },
          { setting: 'Hooks', value: `${result.summary.hooksEnabled} enabled` },
          { setting: 'Enforcement Gates', value: gatesEnabled ? 'Enabled' : 'Disabled' },
          {
            setting: 'Documents',
            value: ingestDocs
              ? docsIngested > 0
                ? `${docsIngested} ingested (${docsChunks} chunks)`
                : 'No documents found'
              : 'Skipped',
          },
        ],
      });

      output.writeln('');
      output.printBox(
        [
          'Support Monomind:',
          `  ⭐ Star on GitHub:       ${output.highlight('https://github.com/monoes/monomind')}`,
          `  💬 Join the community:   ${output.highlight('https://monoes.me')}`,
        ].join('\n'),
        'Support Monomind',
      );

      void embeddingsInitialized;
      return { success: true, data: result };
    } catch (error) {
      if (error instanceof Error && error.message === 'User cancelled') {
        output.printInfo('Setup cancelled');
        return { success: true };
      }
      throw error;
    }
  },
};
